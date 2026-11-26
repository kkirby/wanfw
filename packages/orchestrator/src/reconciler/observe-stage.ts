import { join } from "node:path";
import { readdir, rm } from "node:fs/promises";
import { atomicWriteFile } from "@wanfw/core-schemas";
import type { StateStore } from "../state-store/store.js";
import type { DesiredState } from "../desired-state/index.js";
import type { NamedStage, ReconcileRunContext, ServiceError, StageError, StageResult } from "./types.js";
import type { GatedService } from "./gate-stage.js";
import type { DockerClient } from "../execute/docker-client.js";
import type { PlanGraph } from "./plan-stage.js";
import type { RouteCert } from "../certs/routing.js";
import type { RenewalState } from "../renewal/scheduler.js";
import { gcPluginStatuses } from "../status/plugin-status.js";
import { readTombstones, shouldRemoveOrphanVolume } from "../desired-state/tombstones.js";
import { observeExposure, writeExposureStatus } from "../execute/exposure.js";
import type { NetworkPlanLike } from "../execute/proxy-container.js";

export interface ObserveStageDeps {
  store: StateStore;
  docker: DockerClient;
  statusDir: string;
  /** meta.storedAt / meta.names of the wildcard cert's current generation, or undefined if it's never been stored -- same shape/source RENEWAL already reads (T4.6). Optional so existing callers/tests that don't care about cert status keep working unchanged. */
  /** Renewal bookkeeping per cert, so a service shows its own cert's issuance error. */
  readRenewalState?: (certName: string) => RenewalState;
  /** This host's LAN IP, when the installer provided it (WANFW_HOST_LAN_IP), for bridge-mode forward instructions. */
  hostLanIp?: string;
  /** wanfw_desired, for delete-with-volumes tombstones written by tier1. */
  desiredDir?: string;
  /** The last GATE snapshot, used when this run failed before GATE (so pending approvals still show as pending). */
  gateSnapshotHolder?: { services: Map<string, GatedService> };
}

/** What a service's route is served with, and how its own cert's issuance is going. */
export interface ServiceCertStatus {
  /** The cert actually serving the route (absent: Caddy's internal CA, which browsers don't trust). */
  name?: string;
  source: RouteCert["source"];
  /** The cert this service is meant to be served by under the current cert mode. */
  preferred?: string;
  notAfter?: string;
  /** The preferred cert's last issuance failure, while it's failing. */
  renewalError?: string;
  nextAttemptAt?: string;
}

export type ServicePhase = "pending" | "reconciling" | "live" | "degraded" | "pending-approval" | "error";

/** What Docker says about a service's container. */
export interface ServiceContainerSummary {
  name: string;
  state: string;
  health?: string;
  restartCount: number;
  exitCode?: number;
  startedAt?: string;
  image: string;
}

export interface ServiceStatusDoc {
  serviceId: string;
  phase: ServicePhase;
  endpoints: string[];
  certNotAfter: string | null;
  /** The managed container's real name (e.g. `wanfw_<id>`), so tier1's logs/stats calls never guess the naming convention. Absent until a container exists. */
  containerName?: string;
  container?: ServiceContainerSummary;
  cert?: ServiceCertStatus;
  lastError?: StageError;
  needsPersist?: { toVersion: number };
  observedAt: string;
}

/**
 * A service's phase, most specific problem first:
 * 1. it failed a stage this run (bad doc, failed plan/validate/execute) -> error
 * 2. it's waiting on an approval -> pending-approval
 * 3. its container is crash-looping or exited non-zero -> error
 * 4. its container's healthcheck says unhealthy -> degraded
 * 5. its container is running -> live
 * otherwise it hasn't come up yet -> reconciling
 */
function computeServicePhase(
  serviceError: StageError | undefined,
  gate: GatedService | undefined,
  container: ServiceContainerSummary | undefined,
): { phase: ServicePhase; containerProblem?: string } {
  if (serviceError) return { phase: "error" };
  if (gate && !gate.approved) return { phase: "pending-approval" };
  if (container) {
    if (container.state === "restarting") {
      return { phase: "error", containerProblem: `container is restarting (restarted ${container.restartCount} time(s)${container.exitCode !== undefined ? `, last exit code ${container.exitCode}` : ""})` };
    }
    if ((container.state === "exited" || container.state === "dead") && container.exitCode !== 0) {
      return { phase: "error", containerProblem: `container exited with code ${container.exitCode ?? "unknown"}` };
    }
    if (container.health === "unhealthy") return { phase: "degraded", containerProblem: "container healthcheck reports unhealthy" };
    if (container.state === "running") return { phase: "live" };
  }
  return { phase: "reconciling" };
}

/**
 * OBSERVE stage (§7 OBSERVE, §13, ADR-9, T3.9): the last pipeline stage.
 * Inspects every `wanfw.managed=true` object (unlabeled bystanders are
 * structurally invisible -- the DockerClient GC queries only ever ask for
 * managed objects), writes a per-service status document, and garbage
 * collects labeled objects whose `wanfw.service` no longer appears in
 * desired state: containers first, then their per-service networks, then
 * volumes -- and volumes only when the object itself was labeled
 * `wanfw.removeVolumesOnDelete=true` at creation time (T3.8's ensureVolume
 * sets this from the service doc's `expose.removeVolumesOnDelete`, default
 * false, so data survives service removal unless explicitly opted in).
 */
export function buildObserveStage(deps: ObserveStageDeps): NamedStage {
  return {
    name: "observe",
    // Runs even when an earlier stage failed: status must always reflect
    // this run, or every service's doc freezes at its last "live".
    finally: true,
    run: async (ctx: ReconcileRunContext): Promise<StageResult> => {
      const desiredState = ctx.desiredState as DesiredState | undefined;
      const gateSnapshot = (ctx.gateSnapshot as Map<string, GatedService> | undefined) ?? deps.gateSnapshotHolder?.services;
      if (!desiredState?.framework) {
        return { ok: true };
      }

      // Services whose documents failed to load this run still exist as far
      // as the operator is concerned: never GC them, and keep their status.
      const unloadable = (ctx.unloadableServiceIds as Set<string> | undefined) ?? new Set<string>();
      const desiredServiceIds = new Set([...desiredState.services.keys(), ...unloadable]);
      // GC acts only on a complete picture of desired state: if anything
      // failed to load this run, removing "orphans" could remove real services.
      const gcAllowed = ctx.gcUnsafe !== true;
      const planId = (ctx.executedPlanId as string | undefined) ?? "observe";
      const journal = (step: string, payload: unknown, result: unknown) => {
        deps.store.appendJournal({
          plan_id: planId,
          step,
          payload_json: JSON.stringify(payload),
          result: JSON.stringify(result),
          ts: new Date().toISOString(),
        });
      };

      // GC order: containers -> networks -> volumes (opt-in only).
      if (gcAllowed) {
        const containers = await deps.docker.listManagedContainers();
        const orphanContainers = containers.filter((c) => c.labels["wanfw.service"] && !desiredServiceIds.has(c.labels["wanfw.service"]!));
        for (const c of orphanContainers) {
          await deps.docker.removeContainer(c.id);
          journal(`gc:container:${c.name}`, { name: c.name }, { removed: true });
        }

        const networks = await deps.docker.listManagedNetworks();
        const orphanNetworks = networks.filter((n) => n.labels["wanfw.service"] && !desiredServiceIds.has(n.labels["wanfw.service"]!));
        for (const n of orphanNetworks) {
          // The proxy is attached to every service network and (no longer
          // being recreated on every service change) is still attached to
          // this one; Docker refuses to remove a network with endpoints, so
          // detach managed containers first.
          const inspected = await deps.docker.inspectNetwork(n.name);
          for (const containerName of inspected?.containers ?? []) {
            const attached = await deps.docker.findManagedContainerByName(containerName);
            if (attached) {
              await deps.docker.disconnectNetwork(attached.id, n.name);
              journal(`gc:disconnect:${containerName}->${n.name}`, { name: n.name, container: containerName }, { disconnected: true });
            }
          }
          await deps.docker.removeNetwork(n.id);
          journal(`gc:network:${n.name}`, { name: n.name }, { removed: true });
        }

        const volumes = await deps.docker.listManagedVolumes();
        const tombstones = deps.desiredDir ? await readTombstones(deps.desiredDir) : new Map();
        const orphanVolumes = volumes.filter((v) => v.labels["wanfw.service"] && !desiredServiceIds.has(v.labels["wanfw.service"]!));
        for (const v of orphanVolumes) {
          if (shouldRemoveOrphanVolume(v, tombstones.get(v.labels["wanfw.service"]!))) {
            await deps.docker.removeVolume(v.name);
            journal(`gc:volume:${v.name}`, { name: v.name }, { removed: true });
          } else {
            journal(`gc:volume:${v.name}`, { name: v.name }, { removed: false, reason: "volume deletion not requested, data kept" });
          }
        }
      } else {
        journal("gc:skipped", {}, { reason: "desired state didn't fully load this run" });
      }

      // Status documents (§13): one per desired service (including ones whose
      // document failed to load -- they show that error rather than vanishing).
      const remainingContainers = await deps.docker.listManagedContainers();
      const routeCerts = (ctx.planGraph as PlanGraph | undefined)?.routeCerts;
      const failures = (ctx.serviceErrors as Map<string, ServiceError> | undefined) ?? new Map<string, ServiceError>();
      const observedAt = new Date().toISOString();
      const docs = [...desiredState.services.entries()].map(([id, doc]) => [id, doc] as const);
      for (const id of unloadable) if (!desiredState.services.has(id)) docs.push([id, undefined as never]);
      for (const [serviceId, doc] of docs) {
        const gate = gateSnapshot?.get(serviceId);
        const listed = remainingContainers.find((c) => c.labels["wanfw.service"] === serviceId);
        const inspected = listed ? await deps.docker.inspectContainer(listed.name).catch(() => undefined) : undefined;
        const container: ServiceContainerSummary | undefined = listed
          ? {
              name: listed.name,
              state: inspected?.state ?? listed.state,
              restartCount: inspected?.restartCount ?? 0,
              image: inspected?.image ?? "",
              ...(inspected?.health ? { health: inspected.health } : {}),
              ...(inspected?.exitCode !== undefined ? { exitCode: inspected.exitCode } : {}),
              ...(inspected?.startedAt ? { startedAt: inspected.startedAt } : {}),
            }
          : undefined;
        const hostname = (doc?.spec.expose as { hostname?: string } | undefined)?.hostname;
        const failure = failures.get(serviceId);
        const serviceError: StageError | undefined = failure
          ? { stage: failure.stage, ...(failure.plugin ? { plugin: failure.plugin } : {}), message: failure.message }
          : undefined;
        const { phase, containerProblem } = computeServicePhase(serviceError, gate, container);
        // The one wildcard cert covers every exposed hostname (T4.5's
        // convention), so a renewal problem is only this service's own
        // lastError when its hostname is actually among the names that
        // cert is required to (or does) cover.
        const routeCert = routeCerts?.find((r) => r.serviceId === serviceId);
        const renewal = routeCert?.preferred ? deps.readRenewalState?.(routeCert.preferred) : undefined;
        const cert: ServiceCertStatus | undefined = routeCert
          ? {
              source: routeCert.source,
              ...(routeCert.certName ? { name: routeCert.certName } : {}),
              ...(routeCert.preferred ? { preferred: routeCert.preferred } : {}),
              ...(routeCert.notAfter ? { notAfter: routeCert.notAfter } : {}),
              ...(renewal && renewal.consecutiveFailures > 0 && renewal.lastError ? { renewalError: renewal.lastError.message } : {}),
              ...(renewal?.nextAttemptAt ? { nextAttemptAt: renewal.nextAttemptAt } : {}),
            }
          : undefined;
        // Only a RUNNING service's missing cert is its problem; for one that's
        // waiting for approval or failing, the cert is a consequence, not the cause.
        const certProblem: StageError | undefined =
          phase === "live" && cert?.source === "internal"
            ? { stage: "certs", message: `no trusted certificate yet${cert.renewalError ? ` -- issuing ${cert.preferred} failed: ${cert.renewalError}` : ""}` }
            : undefined;
        const lastError =
          serviceError ?? (containerProblem ? { stage: "container", message: containerProblem } : undefined) ?? certProblem;
        // Running, but browsers won't trust it yet: degraded, not "live".
        const effectivePhase: ServicePhase = phase === "live" && certProblem ? "degraded" : phase;
        const statusDoc: ServiceStatusDoc = {
          serviceId,
          phase: effectivePhase,
          endpoints: hostname ? [hostname] : [],
          certNotAfter: cert?.notAfter ?? null,
          ...(cert ? { cert } : {}),
          ...(container ? { containerName: container.name, container } : {}),
          ...(lastError ? { lastError } : {}),
          ...(doc?.needsPersist ? { needsPersist: doc.needsPersist } : {}),
          observedAt,
        };
        await atomicWriteFile(join(deps.statusDir, "services", `${serviceId}.json`), JSON.stringify(statusDoc, null, 2));
      }

      // Status docs for services no longer in desired state are stale (§13
      // documents are a projection of desired state, same lifecycle as the
      // Docker objects GC'd above).
      const existingStatusFiles = await readdir(join(deps.statusDir, "services")).catch(() => [] as string[]);
      for (const file of existingStatusFiles) {
        const serviceId = file.replace(/\.json$/, "");
        if (!desiredServiceIds.has(serviceId)) {
          await rm(join(deps.statusDir, "services", file), { force: true });
        }
      }

      // Same stale-projection lifecycle for wanfw_status/plugins/<id>.json
      // (status.report docs): untrust triggers a reconcile, so GC'ing here
      // needs no extra hook in the admin socket's untrust path.
      const trustedIds = new Set(deps.store.listTrustRecords().filter((r) => !r.revoked_at).map((r) => r.plugin_id));
      await gcPluginStatuses(deps.statusDir, trustedIds);

      // Where the proxy is actually reachable, straight from Docker: the
      // answer to "what do I forward my router to?" that used to require
      // `docker inspect`. Best-effort -- never fails the stage.
      try {
        const exposure = await observeExposure({
          docker: deps.docker,
          networkPlan: (ctx.planGraph as { networkPlan?: NetworkPlanLike } | undefined)?.networkPlan,
          providerId: (desiredState.framework.spec.roles as Record<string, string> | undefined)?.networkProvider,
          hostLanIp: deps.hostLanIp,
        });
        await writeExposureStatus(deps.statusDir, exposure);
      } catch (err) {
        journal("observe:exposure", {}, { error: (err as Error).message });
      }

      return { ok: true };
    },
  };
}
