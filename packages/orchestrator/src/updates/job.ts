import { join } from "node:path";
import { atomicWriteFile } from "@wanfw/core-schemas";
import type { DockerClient, ImageInfo } from "../execute/docker-client.js";
import type { ImagePinRow, StateStore } from "../state-store/store.js";
import type { Logger } from "../logger.js";
import type { AuditLog } from "../audit-log.js";
import type { ImageTarget, ImageTargetsHolder } from "../reconciler/execute-stage.js";
import { readableDockerError } from "../reconciler/types.js";
import { checkIntervalMs, isInWindow, localTimeZone, type UpdatePolicy } from "./policy.js";
import { digestFor, digestHash, digestMayBeLocal, imageHasDigest, shortId } from "./image-ref.js";
import { dropPinName, savePin } from "./pins.js";

/** A newer image for a service's tag than the one it runs. */
export interface UpdateCandidate {
  /** The registry digest it was found under (`sha256:...`), when found by asking the registry. */
  digest?: string;
  /** The local image id, when Docker already has it (a rebuild, or someone already pulled it). */
  imageId?: string;
  /** True when the image was built on this machine (it has no registry digest). */
  local?: boolean;
  since: string;
}

export interface UpdateResult {
  kind: "updated" | "rolled-back" | "failed";
  at: string;
  detail: string;
  from?: string;
  to?: string;
}

/** Per-service updater bookkeeping, stored as one JSON document (`image_updates`). */
export interface UpdateState {
  /** Last time the registry was asked (or, for a locally built image, the last full check). */
  lastCheckedAt?: string;
  nextCheckAt?: string;
  checkError?: string;
  available?: UpdateCandidate;
  /** A version that was rolled back from: never offered again until something newer appears. */
  skipped?: { imageId?: string; digest?: string };
  /** Set while the new image is being downloaded (an install in progress). */
  downloading?: { since: string };
  /** Set while a just-installed version is on probation. */
  watch?: { imageId: string; fromImageId: string; startedAt: string; until: string };
  lastResult?: UpdateResult;
  /** Superseded images to remove once nothing uses them (`after`: not before this time). */
  removeImages?: Array<{ imageId: string; after: string }>;
  /**
   * The registry said it has no such image, for an image whose digest
   * doesn't prove it came from one (Docker's containerd image store gives
   * local builds a digest too): treated as built on this machine, so only
   * local rebuilds are watched. A manual check asks the registry again.
   */
  notInRegistry?: { since: string; error: string };
}

export type UpdateSummary =
  | "off"
  | "not-checked"
  | "up-to-date"
  | "update-available"
  | "waiting-for-window"
  | "downloading"
  | "updating"
  | "check-failed";

/** One service's update status, as the CLI, the web UI and `updates.json` see it. */
export interface ServiceUpdateStatus {
  serviceId: string;
  ref: string;
  policy: UpdatePolicy;
  summary: UpdateSummary;
  running?: { imageId: string; digest: string | null; since: string; source: ImagePinRow["source"] };
  previous?: { imageId: string; digest: string | null };
  /** Built on this machine: there's no registry to ask, so only rebuilds are noticed. */
  localOnly: boolean;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  checkError?: string;
  available?: UpdateCandidate & { waitingForWindow?: boolean };
  skipped?: { imageId?: string; digest?: string };
  watch?: UpdateState["watch"];
  downloading?: UpdateState["downloading"];
  lastResult?: UpdateResult;
}

export interface UpdatesSnapshot {
  generatedAt: string;
  /** The time zone install windows are read in (the orchestrator's TZ). */
  timeZone: string;
  services: ServiceUpdateStatus[];
}

export interface ApplyOutcome {
  serviceId: string;
  result: "applied" | "up-to-date";
  from?: string;
  to?: string;
  detail: string;
}

export interface RollbackOutcome {
  serviceId: string;
  from: string;
  to: string;
  detail: string;
}

export class UpdateError extends Error {
  constructor(
    message: string,
    readonly code: "not-found" | "conflict" | "failed",
  ) {
    super(message);
  }
}

export interface UpdateJobDeps {
  store: StateStore;
  docker: DockerClient;
  targets: ImageTargetsHolder;
  statusDir: string;
  log: Logger;
  auditLog?: Pick<AuditLog, "append">;
  /** A service's pin moved: reconcile so EXECUTE recreates its container. */
  onPinChanged: (serviceId: string) => void;
  /** The service's current error, if any (shown when a new version never came up). */
  readServiceError?: (serviceId: string) => string | undefined;
  now?: () => Date;
  random?: () => number;
  tickMs?: number;
  /** How long a just-installed version is watched before it counts as good. */
  watchMs?: number;
  /** How long the previous image is kept after a good update (for `rollback` without a download). */
  keepPreviousMs?: number;
}

export const UPDATES_STATUS_FILE = "updates.json";
const DEFAULT_TICK_MS = 60_000;
export const DEFAULT_WATCH_MS = 10 * 60_000;
const DEFAULT_KEEP_PREVIOUS_MS = 7 * 24 * 3600_000;
/** A failed registry check is retried this soon (at most), rather than after a whole interval. */
const CHECK_ERROR_RETRY_MS = 3600_000;
/** How long after an install a missing container plus a service error counts as "the new version can't be created". */
const CREATE_GRACE_MS = 2 * 60_000;
/** Spread scheduled checks over a few minutes so a reboot doesn't line every service up on the same minute. */
const CHECK_JITTER_MS = 5 * 60_000;

/**
 * Keeps service images up to date, per each service's update policy.
 *
 * - **Checking**: every minute, compares each service's pinned image with
 *   the local image for its tag (a rebuild or a manual pull shows up
 *   within a minute), and -- once per check interval, one service per
 *   tick -- with the digest the registry serves for the tag.
 * - **Installing** (auto, inside the window; or on request): pulls the
 *   new image if needed, moves the service's pin and asks for a
 *   reconcile, which recreates the container. One install per tick.
 * - **Watching**: for 10 minutes after an install, a container that
 *   restarts, exits, turns unhealthy or never comes up on the new image
 *   is rolled back to the previous image, and that version is skipped.
 * - **Cleanup**: superseded images are removed once nothing uses them;
 *   the previous image is kept 7 days after a good update.
 *
 * Every operation runs one at a time (ticks, checks, installs and
 * rollbacks from the CLI or web UI queue behind each other).
 */
export class UpdateJob {
  private timer: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly watchMs: number;
  private readonly keepPreviousMs: number;

  constructor(private readonly deps: UpdateJobDeps) {
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
    this.watchMs = deps.watchMs ?? DEFAULT_WATCH_MS;
    this.keepPreviousMs = deps.keepPreviousMs ?? DEFAULT_KEEP_PREVIOUS_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.kick(), this.deps.tickMs ?? DEFAULT_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Runs one pass now (queued behind anything in flight). Never throws. */
  kick(): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.tick();
      } catch (err) {
        this.deps.log.warn("image update pass failed", { component: "updates", error: (err as Error).message });
      }
    });
  }

  /** Checks one service (or every service that isn't `off`) right now, registry included. */
  check(serviceId?: string): Promise<ServiceUpdateStatus[]> {
    return this.serialize(async () => {
      const targets = serviceId ? [this.requireTarget(serviceId)] : this.sortedTargets().filter((t) => t.policy.mode !== "off");
      for (const target of targets) {
        const pin = this.pinFor(target);
        if (!pin) continue;
        await this.checkLocal(target, pin);
        await this.checkRegistry(target, pin, { manual: true });
      }
      await this.writeStatus();
      const ids = new Set(targets.map((t) => t.serviceId));
      return this.snapshot().services.filter((s) => ids.has(s.serviceId));
    });
  }

  /**
   * Installs the newer image now.
   * - `wanfwctl`: checks first (registry included), and installs even a
   *   version that was rolled back before -- an explicit request.
   * - `tier1`: installs only the update the checker already found.
   */
  apply(serviceId: string, source: "wanfwctl" | "tier1"): Promise<ApplyOutcome> {
    return this.serialize(async () => {
      const target = this.requireTarget(serviceId);
      const pin = this.pinFor(target);
      if (!pin) throw new UpdateError(`${serviceId} hasn't been deployed yet`, "conflict");
      if (this.state(serviceId).watch) {
        throw new UpdateError(`${serviceId} is still being watched after its last update; try again in a few minutes`, "conflict");
      }
      if (source === "wanfwctl") {
        await this.checkLocal(target, pin, { ignoreSkipped: true });
        await this.checkRegistry(target, pin, { ignoreSkipped: true, manual: true });
      }
      const outcome = await this.install(target, pin, source);
      await this.writeStatus();
      return outcome;
    });
  }

  /** Goes back to the image the service ran before its last update, and skips the current one. */
  rollback(serviceId: string): Promise<RollbackOutcome> {
    return this.serialize(async () => {
      const target = this.requireTarget(serviceId);
      const pin = this.pinFor(target);
      if (!pin) throw new UpdateError(`${serviceId} hasn't been deployed yet`, "conflict");
      const outcome = await this.revert(target, pin, "rolled back by wanfwctl");
      await this.writeStatus();
      return outcome;
    });
  }

  snapshot(): UpdatesSnapshot {
    const now = this.now();
    const services: ServiceUpdateStatus[] = [];
    for (const target of this.sortedTargets()) {
      const pin = this.deps.store.getImagePin(target.serviceId);
      const state = this.state(target.serviceId);
      const waitingForWindow = Boolean(state.available) && target.policy.mode === "auto" && !isInWindow(target.policy.window, now);
      const currentPin = pin && pin.ref === target.ref ? pin : undefined;
      services.push({
        serviceId: target.serviceId,
        ref: target.ref,
        policy: target.policy,
        summary: summarize(target.policy, state, waitingForWindow),
        ...(currentPin
          ? {
              running: { imageId: currentPin.image_id, digest: currentPin.digest, since: currentPin.pinned_at, source: currentPin.source },
              ...(currentPin.previous_image_id ? { previous: { imageId: currentPin.previous_image_id, digest: currentPin.previous_digest } } : {}),
            }
          : {}),
        localOnly: Boolean(currentPin && isLocalOnly(currentPin, state)),
        ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
        ...(state.nextCheckAt && target.policy.mode !== "off" ? { nextCheckAt: state.nextCheckAt } : {}),
        ...(state.checkError ? { checkError: state.checkError } : {}),
        ...(state.available ? { available: { ...state.available, ...(waitingForWindow ? { waitingForWindow } : {}) } } : {}),
        ...(state.skipped ? { skipped: state.skipped } : {}),
        ...(state.watch ? { watch: state.watch } : {}),
        ...(state.downloading ? { downloading: state.downloading } : {}),
        ...(state.lastResult ? { lastResult: state.lastResult } : {}),
      });
    }
    return { generatedAt: now.toISOString(), timeZone: localTimeZone(), services };
  }

  // -- one pass ---------------------------------------------------------------

  private async tick(): Promise<void> {
    if (!this.deps.targets.ready) return;
    await this.forgetRemovedServices();
    const targets = this.sortedTargets();

    for (const target of targets) {
      const pin = this.pinFor(target);
      if (pin && this.state(target.serviceId).watch) await this.assessWatch(target, pin);
    }

    const active = targets.filter((t) => t.policy.mode !== "off");
    for (const target of active) {
      const pin = this.pinFor(target);
      if (pin) await this.checkLocal(target, pin);
    }

    // At most one registry lookup per pass: the most overdue service.
    const now = this.now().getTime();
    const due = active
      .map((target) => ({ target, next: this.state(target.serviceId).nextCheckAt }))
      .filter(({ next }) => !next || Date.parse(next) <= now)
      .sort((a, b) => (a.next ? Date.parse(a.next) : 0) - (b.next ? Date.parse(b.next) : 0))[0];
    if (due) {
      const pin = this.pinFor(due.target);
      if (pin) await this.checkRegistry(due.target, pin);
    }

    // At most one automatic install per pass, oldest finding first.
    const ready = active
      .filter((t) => t.policy.mode === "auto" && isInWindow(t.policy.window, this.now()))
      .map((target) => ({ target, state: this.state(target.serviceId) }))
      .filter(({ state }) => state.available && !state.watch)
      .sort((a, b) => Date.parse(a.state.available!.since) - Date.parse(b.state.available!.since))[0];
    if (ready) {
      const pin = this.pinFor(ready.target);
      if (pin) {
        try {
          await this.install(ready.target, pin, "auto");
        } catch (err) {
          // Download failures are already recorded; anything else is recorded here.
          if (!(err instanceof UpdateError)) this.recordFailure(ready.target.serviceId, `couldn't install the update: ${(err as Error).message}`);
        }
      }
    }

    await this.removeSupersededImages();
    await this.writeStatus();
  }

  // -- checking ---------------------------------------------------------------

  /** Has the tag moved locally (a rebuild, or someone pulled) to an image the service doesn't run? */
  private async checkLocal(target: ImageTarget, pin: ImagePinRow, opts: { ignoreSkipped?: boolean } = {}): Promise<void> {
    const state = this.state(target.serviceId);
    const tagged = await this.deps.docker.inspectImage(target.ref);
    const isLocalBuild = isLocalOnly(pin, state);
    if (isLocalBuild) {
      // Nothing to ask a registry: this local check is the whole check.
      state.lastCheckedAt = this.now().toISOString();
      state.nextCheckAt = new Date(this.now().getTime() + checkIntervalMs(target.policy.check)).toISOString();
      delete state.checkError;
    }
    if (!tagged || tagged.id === pin.image_id) {
      if (state.available?.imageId && !state.available.digest) delete state.available;
      this.setState(target.serviceId, state);
      return;
    }
    if (!opts.ignoreSkipped && state.skipped?.imageId === tagged.id) {
      if (state.available?.imageId === tagged.id) delete state.available;
      this.setState(target.serviceId, state);
      return;
    }
    if (state.available?.imageId !== tagged.id) {
      const found = digestFor(tagged, target.ref);
      // A rebuild of a locally built image is a local candidate even when Docker gives it a digest.
      const digest = found && !(isLocalBuild && digestMayBeLocal(found, tagged.id)) ? found : null;
      state.available = {
        imageId: tagged.id,
        ...(digest ? { digest: digestHash(digest) } : { local: true }),
        since: state.available?.digest && digest && digestHash(digest) === state.available.digest ? state.available.since : this.now().toISOString(),
      };
    }
    this.setState(target.serviceId, state);
  }

  /** Does the registry serve a different image for the tag than the one the service runs? */
  private async checkRegistry(target: ImageTarget, pin: ImagePinRow, opts: { ignoreSkipped?: boolean; manual?: boolean } = {}): Promise<void> {
    if (!pin.digest) return; // built locally: checkLocal is the whole check
    const state = this.state(target.serviceId);
    // A registry already said it doesn't have this one: only a manual check asks again.
    if (isLocalOnly(pin, state) && !opts.manual) return;
    const nowMs = this.now().getTime();
    state.lastCheckedAt = new Date(nowMs).toISOString();
    let digest: string;
    try {
      digest = await this.deps.docker.registryDigest(target.ref);
    } catch (err) {
      const error = readableDockerError((err as Error).message);
      if (digestMayBeLocal(pin.digest, pin.image_id) && registryHasNoSuchImage(error)) {
        // Most likely built on this machine (containerd image store): not an error.
        if (!state.notInRegistry) {
          this.deps.log.info("no registry has this image; treating it as built on this machine and watching for rebuilds", {
            component: "updates",
            serviceId: target.serviceId,
            ref: target.ref,
            registry: error,
          });
        }
        state.notInRegistry = { since: state.notInRegistry?.since ?? new Date(nowMs).toISOString(), error };
        delete state.checkError;
        state.nextCheckAt = new Date(nowMs + checkIntervalMs(target.policy.check)).toISOString();
        this.setState(target.serviceId, state);
        return;
      }
      state.checkError = error;
      state.nextCheckAt = new Date(nowMs + Math.min(checkIntervalMs(target.policy.check), CHECK_ERROR_RETRY_MS)).toISOString();
      this.setState(target.serviceId, state);
      this.deps.log.warn("image update check failed", { component: "updates", serviceId: target.serviceId, ref: target.ref, error: state.checkError });
      return;
    }
    delete state.checkError;
    delete state.notInRegistry;
    state.nextCheckAt = new Date(nowMs + checkIntervalMs(target.policy.check) + Math.floor(this.random() * CHECK_JITTER_MS)).toISOString();

    const running = await this.deps.docker.inspectImage(pin.image_id);
    if (running && imageHasDigest(running, target.ref, digest)) {
      // Up to date with the registry; a local candidate (a rebuild) stays.
      if (state.available?.digest) delete state.available;
    } else if (!opts.ignoreSkipped && state.skipped?.digest === digest) {
      if (state.available?.digest === digest) delete state.available;
    } else if (state.available?.digest !== digest) {
      const tagged = await this.deps.docker.inspectImage(target.ref);
      const alreadyHere = tagged && imageHasDigest(tagged, target.ref, digest) ? tagged.id : undefined;
      state.available = { digest, ...(alreadyHere ? { imageId: alreadyHere } : {}), since: new Date(nowMs).toISOString() };
      this.deps.log.info("image update available", { component: "updates", serviceId: target.serviceId, ref: target.ref, digest });
    }
    this.setState(target.serviceId, state);
  }

  // -- installing, watching, rolling back --------------------------------------

  private async install(target: ImageTarget, pin: ImagePinRow, source: "auto" | "wanfwctl" | "tier1"): Promise<ApplyOutcome> {
    const state = this.state(target.serviceId);
    const candidate = state.available;
    if (!candidate) {
      return { serviceId: target.serviceId, result: "up-to-date", detail: `${target.ref} is up to date` };
    }

    let image: ImageInfo | undefined = candidate.imageId ? await this.deps.docker.inspectImage(candidate.imageId) : undefined;
    if (!image) {
      this.setState(target.serviceId, { ...state, downloading: { since: this.now().toISOString() } });
      try {
        await this.deps.docker.pullImage(target.ref);
        image = await this.deps.docker.inspectImage(target.ref);
        if (!image) throw new Error("Docker doesn't have it after the pull");
      } catch (err) {
        const message = `couldn't download ${target.ref}: ${readableDockerError((err as Error).message)}`;
        this.recordFailure(target.serviceId, message);
        throw new UpdateError(message, "failed");
      } finally {
        const latest = this.state(target.serviceId);
        delete latest.downloading;
        this.setState(target.serviceId, latest);
      }
      Object.assign(state, this.state(target.serviceId));
    }
    if (image.id === pin.image_id) {
      delete state.available;
      this.setState(target.serviceId, state);
      return { serviceId: target.serviceId, result: "up-to-date", detail: `${target.ref} is up to date` };
    }

    const at = this.now();
    await savePin(this.deps.store, this.deps.docker, {
      service_id: target.serviceId,
      ref: target.ref,
      image_id: image.id,
      digest: digestFor(image, target.ref),
      pinned_at: at.toISOString(),
      source: "update",
      previous_image_id: pin.image_id,
      previous_digest: pin.digest,
    });
    // The image before the previous one is no rollback target any more.
    if (pin.previous_image_id && pin.previous_image_id !== image.id) this.scheduleRemoval(state, pin.previous_image_id, at);
    delete state.available;
    delete state.skipped;
    state.watch = {
      imageId: image.id,
      fromImageId: pin.image_id,
      startedAt: at.toISOString(),
      until: new Date(at.getTime() + this.watchMs).toISOString(),
    };
    this.setState(target.serviceId, state);
    this.deps.auditLog?.append({
      type: "image.update",
      details: { serviceId: target.serviceId, ref: target.ref, from: pin.image_id, to: image.id, source },
    });
    this.deps.log.info("installing image update", {
      component: "updates",
      serviceId: target.serviceId,
      ref: target.ref,
      from: shortId(pin.image_id),
      to: shortId(image.id),
      source,
    });
    this.deps.onPinChanged(target.serviceId);
    return {
      serviceId: target.serviceId,
      result: "applied",
      from: pin.image_id,
      to: image.id,
      detail: `${target.ref}: ${shortId(pin.image_id)} -> ${shortId(image.id)}; the container is being recreated and watched for ${Math.round(this.watchMs / 60_000)} minutes`,
    };
  }

  private async assessWatch(target: ImageTarget, pin: ImagePinRow): Promise<void> {
    const state = this.state(target.serviceId);
    const watch = state.watch!;
    if (pin.image_id !== watch.imageId) {
      // The pin moved some other way (a rollback, the image name changed): nothing to watch.
      delete state.watch;
      this.setState(target.serviceId, state);
      return;
    }
    const container = await this.deps.docker.inspectContainer(target.containerName);
    const overdue = this.now().getTime() >= Date.parse(watch.until);
    if (container?.imageId === watch.imageId) {
      const problem =
        container.state === "restarting"
          ? "the new version keeps restarting"
          : container.state === "exited" || container.state === "dead"
            ? `the new version exited${container.exitCode !== undefined ? ` with code ${container.exitCode}` : ""}`
            : container.health === "unhealthy"
              ? "the new version's healthcheck says unhealthy"
              : container.restartCount > 0
                ? `the new version restarted ${container.restartCount} time${container.restartCount === 1 ? "" : "s"}`
                : undefined;
      if (problem) {
        await this.revert(target, pin, problem);
        return;
      }
      if (overdue) {
        const at = this.now();
        state.lastResult = {
          kind: "updated",
          at: at.toISOString(),
          detail: `updated to ${shortId(watch.imageId)}`,
          from: watch.fromImageId,
          to: watch.imageId,
        };
        delete state.watch;
        this.scheduleRemoval(state, watch.fromImageId, new Date(at.getTime() + this.keepPreviousMs));
        this.setState(target.serviceId, state);
        this.deps.log.info("image update succeeded", { component: "updates", serviceId: target.serviceId, ref: target.ref, image: shortId(watch.imageId) });
      }
      return;
    }
    // Not running the new image yet. A container that couldn't even be
    // created (EXECUTE failed) is rolled back after a short grace period
    // (a reconcile may still be in flight); otherwise wait out the watch.
    const why = this.deps.readServiceError?.(target.serviceId);
    const graceOver = this.now().getTime() - Date.parse(watch.startedAt) >= CREATE_GRACE_MS;
    if (overdue || (!container && why && graceOver)) {
      await this.revert(target, pin, `the new version never started${why ? `: ${why}` : ""}`);
    }
  }

  private async revert(target: ImageTarget, pin: ImagePinRow, reason: string): Promise<RollbackOutcome> {
    if (!pin.previous_image_id) throw new UpdateError(`${target.serviceId} has no previous version to go back to`, "conflict");
    let previous = await this.deps.docker.inspectImage(pin.previous_image_id);
    if (!previous && pin.previous_digest) {
      try {
        await this.deps.docker.pullImage(pin.previous_digest);
        previous = await this.deps.docker.inspectImage(pin.previous_image_id);
      } catch (err) {
        this.deps.log.warn("couldn't download the previous image again", { component: "updates", serviceId: target.serviceId, error: (err as Error).message });
      }
    }
    if (!previous) {
      const message = `can't roll ${target.serviceId} back: its previous image (${shortId(pin.previous_image_id)}) is gone${pin.previous_digest ? " and couldn't be downloaded again" : ""}`;
      this.recordFailure(target.serviceId, message);
      throw new UpdateError(message, "failed");
    }
    const at = this.now();
    await savePin(this.deps.store, this.deps.docker, {
      service_id: target.serviceId,
      ref: target.ref,
      image_id: pin.previous_image_id,
      digest: pin.previous_digest,
      pinned_at: at.toISOString(),
      source: "rollback",
      previous_image_id: pin.image_id,
      previous_digest: pin.digest,
    });
    const state = this.state(target.serviceId);
    state.skipped = { imageId: pin.image_id, ...(pin.digest ? { digest: digestHash(pin.digest) } : {}) };
    delete state.watch;
    if (state.available && (state.available.imageId === pin.image_id || (pin.digest && state.available.digest === digestHash(pin.digest)))) delete state.available;
    state.lastResult = { kind: "rolled-back", at: at.toISOString(), detail: reason, from: pin.image_id, to: pin.previous_image_id };
    this.setState(target.serviceId, state);
    this.deps.auditLog?.append({
      type: "image.rollback",
      details: { serviceId: target.serviceId, ref: target.ref, from: pin.image_id, to: pin.previous_image_id, reason },
    });
    this.deps.log.warn("rolled back image update", {
      component: "updates",
      serviceId: target.serviceId,
      ref: target.ref,
      from: shortId(pin.image_id),
      to: shortId(pin.previous_image_id),
      reason,
    });
    this.deps.onPinChanged(target.serviceId);
    return {
      serviceId: target.serviceId,
      from: pin.image_id,
      to: pin.previous_image_id,
      detail: `${target.ref}: back to ${shortId(pin.previous_image_id)} (${reason}); ${shortId(pin.image_id)} won't be installed automatically again`,
    };
  }

  // -- cleanup ----------------------------------------------------------------

  private scheduleRemoval(state: UpdateState, imageId: string, after: Date): void {
    const list = (state.removeImages ?? []).filter((r) => r.imageId !== imageId);
    list.push({ imageId, after: after.toISOString() });
    state.removeImages = list;
  }

  /** Removes images updates replaced, once due: never one any service runs or could roll back to (other than its own expired previous), never one with a name, never forced. */
  private async removeSupersededImages(): Promise<void> {
    const now = this.now().getTime();
    const pins = this.deps.store.listImagePins();
    for (const serviceId of this.deps.store.listUpdateStateIds()) {
      const state = this.state(serviceId);
      if (!state.removeImages?.length) continue;
      const keep: NonNullable<UpdateState["removeImages"]> = [];
      for (const entry of state.removeImages) {
        if (Date.parse(entry.after) > now) {
          keep.push(entry);
          continue;
        }
        const inUse = pins.some((p) => p.image_id === entry.imageId || (p.service_id !== serviceId && p.previous_image_id === entry.imageId));
        if (inUse) continue; // a service runs it again (e.g. rolled back to): forget it
        // Its rollback name goes first; the service no longer goes back to it.
        const ownPin = pins.find((p) => p.service_id === serviceId);
        if (ownPin?.previous_image_id === entry.imageId) await dropPinName(this.deps.docker, serviceId, "previous");
        const image = await this.deps.docker.inspectImage(entry.imageId);
        if (!image || image.repoTags.length > 0) continue;
        try {
          await this.deps.docker.removeImage(entry.imageId);
          this.deps.log.info("removed superseded image", { component: "updates", serviceId, image: shortId(entry.imageId) });
        } catch (err) {
          this.deps.log.info("kept superseded image", { component: "updates", serviceId, image: shortId(entry.imageId), reason: (err as Error).message });
        }
      }
      if (keep.length > 0) state.removeImages = keep;
      else delete state.removeImages;
      this.setState(serviceId, state);
    }
  }

  private async forgetRemovedServices(): Promise<void> {
    const present = this.deps.targets.serviceIds;
    for (const pin of this.deps.store.listImagePins()) {
      if (present.has(pin.service_id)) continue;
      this.deps.store.deleteImagePin(pin.service_id);
      await dropPinName(this.deps.docker, pin.service_id, "current");
      await dropPinName(this.deps.docker, pin.service_id, "previous");
    }
    for (const serviceId of this.deps.store.listUpdateStateIds()) {
      if (!present.has(serviceId)) this.deps.store.deleteUpdateState(serviceId);
    }
  }

  // -- helpers ----------------------------------------------------------------

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private sortedTargets(): ImageTarget[] {
    return [...this.deps.targets.targets.values()].sort((a, b) => a.serviceId.localeCompare(b.serviceId));
  }

  private requireTarget(serviceId: string): ImageTarget {
    const target = this.deps.targets.targets.get(serviceId);
    if (!target) throw new UpdateError(`no deployed service named ${serviceId}`, "not-found");
    return target;
  }

  /** The service's pin, if it's for the image name the service currently asks for (otherwise the next reconcile re-pins it first). */
  private pinFor(target: ImageTarget): ImagePinRow | undefined {
    const pin = this.deps.store.getImagePin(target.serviceId);
    return pin && pin.ref === target.ref ? pin : undefined;
  }

  private state(serviceId: string): UpdateState {
    return this.deps.store.getUpdateState<UpdateState>(serviceId) ?? {};
  }

  private setState(serviceId: string, state: UpdateState): void {
    this.deps.store.setUpdateState(serviceId, state);
  }

  private recordFailure(serviceId: string, detail: string): void {
    const state = this.state(serviceId);
    state.lastResult = { kind: "failed", at: this.now().toISOString(), detail };
    this.setState(serviceId, state);
    this.deps.log.warn("image update failed", { component: "updates", serviceId, detail });
  }

  private async writeStatus(): Promise<void> {
    try {
      await atomicWriteFile(join(this.deps.statusDir, UPDATES_STATUS_FILE), JSON.stringify(this.snapshot(), null, 2), { mode: 0o644 });
    } catch (err) {
      this.deps.log.warn("couldn't write updates status", { component: "updates", error: (err as Error).message });
    }
  }
}

/**
 * Built on this machine: no registry digest at all, or a digest that
 * doesn't prove a registry origin (containerd image store) for an image a
 * registry already said it doesn't have.
 */
function isLocalOnly(pin: Pick<ImagePinRow, "digest" | "image_id">, state: UpdateState): boolean {
  if (!pin.digest) return true;
  return Boolean(state.notInRegistry) && digestMayBeLocal(pin.digest, pin.image_id);
}

/** What a registry answers for a repository it doesn't have (Docker Hub says "denied" rather than "not found"). */
function registryHasNoSuchImage(error: string): boolean {
  return /denied|unauthorized|authentication required|not found|manifest unknown|name unknown|does not exist/i.test(error);
}

function summarize(policy: UpdatePolicy, state: UpdateState, waitingForWindow: boolean): UpdateSummary {
  if (state.downloading) return "downloading";
  if (state.watch) return "updating";
  if (policy.mode === "off") return "off";
  if (state.available) return waitingForWindow ? "waiting-for-window" : "update-available";
  if (state.checkError) return "check-failed";
  return state.lastCheckedAt ? "up-to-date" : "not-checked";
}
