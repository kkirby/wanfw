import { afterEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { makeHarness, type Harness } from "./test-harness.js";
import { UpdateError, type UpdateState } from "./job.js";
import type { UpdateJobDeps } from "./job.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("image update job", () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.cleanup()));
  });
  async function harness(opts: { frameworkUpdates?: Record<string, unknown>; job?: Partial<UpdateJobDeps> } = {}): Promise<Harness> {
    const h = await makeHarness(opts);
    harnesses.push(h);
    return h;
  }

  /** One updater pass, then the reconcile the engine would run if a pin moved. */
  async function pass(h: Harness): Promise<void> {
    const before = h.pinChanges.length;
    await h.job.kick();
    if (h.pinChanges.length > before) await h.reconcile();
  }

  async function deployed(h: Harness, id: string, image: string, updates?: Record<string, unknown>): Promise<void> {
    h.services.set(id, { image, ...(updates ? { updates } : {}) });
    await h.reconcile();
  }

  const state = (h: Harness, id: string) => h.store.getUpdateState<UpdateState>(id) ?? {};
  const summary = (h: Harness, id: string) => h.job.snapshot().services.find((s) => s.serviceId === id)!;

  describe("notify (the default)", () => {
    it("finds a newer registry image but changes nothing until asked", async () => {
      const h = await harness();
      const v1 = h.docker.publish("linuxserver/jellyfin:latest", "v1");
      await deployed(h, "jellyfin", "linuxserver/jellyfin:latest");
      await pass(h);
      expect(summary(h, "jellyfin").summary).toBe("up-to-date");

      const v2 = h.docker.publish("linuxserver/jellyfin:latest", "v2");
      h.advance(DAY);
      await pass(h);
      expect(summary(h, "jellyfin")).toMatchObject({ summary: "update-available", available: { digest: v2.digest } });
      expect(h.docker.containers.get("wanfw_jellyfin")!.imageId).toBe(v1.id);
      expect(h.docker.pullCalls.filter((r) => r === "linuxserver/jellyfin:latest")).toHaveLength(1); // only the first deploy pulled
    });

    it("asks the registry once per interval, one service per pass, and spreads the rest out", async () => {
      const h = await harness({ frameworkUpdates: { check: "6h" } });
      for (const id of ["a", "b", "c"]) await deployed(h, id, `img/${id}:1`);
      await pass(h);
      expect(h.docker.registryCalls).toEqual(["img/a:1"]);
      await pass(h);
      await pass(h);
      expect(h.docker.registryCalls).toEqual(["img/a:1", "img/b:1", "img/c:1"]);
      await pass(h);
      h.advance(5 * HOUR);
      await pass(h);
      expect(h.docker.registryCalls).toHaveLength(3); // nothing due before 6h
      h.advance(HOUR + MINUTE);
      await pass(h);
      expect(h.docker.registryCalls).toHaveLength(4);
    });

    it("off: never checks", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1", { mode: "off" });
      await pass(h);
      h.advance(30 * DAY);
      await pass(h);
      expect(h.docker.registryCalls).toEqual([]);
      expect(summary(h, "web").summary).toBe("off");
    });

    it("a failed check is shown and retried within the hour", async () => {
      const h = await harness({ frameworkUpdates: { check: "weekly" } });
      await deployed(h, "web", "nginx:1");
      h.docker.registry.delete("nginx:1"); // the registry stops answering for it
      await pass(h);
      expect(summary(h, "web")).toMatchObject({ summary: "check-failed", checkError: expect.stringContaining("denied") });
      h.advance(HOUR);
      await pass(h);
      expect(h.docker.registryCalls).toHaveLength(2);
    });
  });

  describe("installing", () => {
    it("wanfwctl update: checks, pulls, moves the pin, and the reconcile recreates the container", async () => {
      const h = await harness();
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "web", "nginx:1");
      const v2 = h.docker.publish("nginx:1", "v2");

      const outcome = await h.job.apply("web", "wanfwctl");
      expect(outcome).toMatchObject({ result: "applied", from: v1.id, to: v2.id });
      await h.reconcile();
      expect(h.docker.containers.get("wanfw_web")!.imageId).toBe(v2.id);
      expect(h.store.getImagePin("web")).toMatchObject({ image_id: v2.id, source: "update", previous_image_id: v1.id });
      expect(summary(h, "web").summary).toBe("updating");
    });

    it("says so when there's nothing newer", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1");
      expect(await h.job.apply("web", "wanfwctl")).toMatchObject({ result: "up-to-date" });
      expect(await h.job.apply("web", "tier1")).toMatchObject({ result: "up-to-date" });
    });

    it("the web UI can only install what the checker already found (it never asks the registry itself)", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      expect(await h.job.apply("web", "tier1")).toMatchObject({ result: "up-to-date" });
      await h.job.check("web");
      expect(await h.job.apply("web", "tier1")).toMatchObject({ result: "applied" });
    });

    it("auto: installs on its own, but only inside the window", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1", { mode: "auto", window: "03:00-05:00" });
      const v2 = h.docker.publish("nginx:1", "v2");
      await pass(h); // 12:00: found, outside the window
      expect(summary(h, "web")).toMatchObject({ summary: "waiting-for-window", available: { waitingForWindow: true } });
      expect(h.pinChanges).toEqual([]);

      h.advance(15 * HOUR + 30 * MINUTE); // 03:30 next day
      await pass(h);
      expect(h.docker.containers.get("wanfw_web")!.imageId).toBe(v2.id);
    });

    it("auto: notices a locally rebuilt image within a pass, whatever the check interval", async () => {
      const h = await harness();
      h.docker.buildLocal("puppy-points:latest", "v1");
      await deployed(h, "puppy", "puppy-points:latest", { mode: "auto", check: "weekly" });
      await pass(h);
      expect(summary(h, "puppy").localOnly).toBe(true);

      const v2 = h.docker.buildLocal("puppy-points:latest", "v2");
      h.advance(MINUTE);
      await pass(h);
      expect(h.docker.containers.get("wanfw_puppy")!.imageId).toBe(v2);
      expect(h.docker.registryCalls).toEqual([]); // nothing to ask a registry about
    });

    it("auto: one install per pass", async () => {
      const h = await harness({ frameworkUpdates: { mode: "auto" } });
      await deployed(h, "a", "img/a:1");
      await deployed(h, "b", "img/b:1");
      h.docker.publish("img/a:1", "v2");
      h.docker.publish("img/b:1", "v2");
      await h.job.check();
      await pass(h);
      expect(h.pinChanges).toHaveLength(1);
      await pass(h);
      expect(h.pinChanges).toHaveLength(2);
    });

    it("won't stack an update on one that's still being watched", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      await h.job.apply("web", "wanfwctl");
      h.docker.publish("nginx:1", "v3");
      await expect(h.job.apply("web", "wanfwctl")).rejects.toMatchObject({ code: "conflict" });
    });

    it("a failed download is reported, and the service keeps running what it had", async () => {
      const h = await harness({ frameworkUpdates: { mode: "auto" } });
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "web", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      await h.job.check("web");
      h.docker.pullError = "toomanyrequests: You have reached your pull rate limit";
      await pass(h);
      expect(summary(h, "web").lastResult).toMatchObject({ kind: "failed", detail: expect.stringContaining("pull rate limit") });
      expect(h.store.getImagePin("web")!.image_id).toBe(v1.id);
    });
  });

  describe("watching and rolling back", () => {
    it("a new version that runs cleanly for the watch period counts as updated", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1");
      const v2 = h.docker.publish("nginx:1", "v2");
      await h.job.apply("web", "wanfwctl");
      await h.reconcile();
      h.advance(9 * MINUTE);
      await pass(h);
      expect(summary(h, "web").summary).toBe("updating");
      h.advance(MINUTE);
      await pass(h);
      expect(summary(h, "web")).toMatchObject({ summary: "up-to-date", lastResult: { kind: "updated", to: v2.id } });
    });

    it("a crash-looping new version is rolled back, and that version is skipped from then on", async () => {
      const h = await harness({ frameworkUpdates: { mode: "auto" } });
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "web", "nginx:1");
      const bad = h.docker.publish("nginx:1", "bad");
      await h.job.check("web");
      await pass(h);
      expect(h.docker.containers.get("wanfw_web")!.imageId).toBe(bad.id);

      h.docker.setContainerState("wanfw_web", "restarting", { exitCode: 1, restartCount: 3 });
      h.advance(MINUTE);
      await pass(h);
      expect(h.docker.containers.get("wanfw_web")!.imageId).toBe(v1.id);
      expect(summary(h, "web").lastResult).toMatchObject({ kind: "rolled-back", detail: "the new version keeps restarting" });
      expect(state(h, "web").skipped).toEqual({ imageId: bad.id, digest: bad.digest });

      // The registry still serves the bad version: not offered again.
      h.advance(2 * DAY);
      await pass(h);
      await pass(h);
      expect(h.docker.containers.get("wanfw_web")!.imageId).toBe(v1.id);
      expect(summary(h, "web").available).toBeUndefined();

      // Something newer is.
      const fixed = h.docker.publish("nginx:1", "fixed");
      h.advance(2 * DAY);
      await pass(h);
      await pass(h);
      expect(h.docker.containers.get("wanfw_web")!.imageId).toBe(fixed.id);
    });

    it("rolls back on an unhealthy healthcheck too", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      await h.job.apply("web", "wanfwctl");
      await h.reconcile();
      h.docker.setContainerState("wanfw_web", "running", { health: "unhealthy" });
      await pass(h);
      expect(summary(h, "web").lastResult).toMatchObject({ kind: "rolled-back", detail: expect.stringContaining("unhealthy") });
    });

    it("a new version that can't even be created is rolled back after a short grace period, with the reason", async () => {
      const h = await harness();
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "web", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      await h.job.apply("web", "wanfwctl");
      // EXECUTE removed the old container and failed to create the new one.
      await h.docker.removeContainer(h.docker.containers.get("wanfw_web")!.id);
      h.serviceErrors.set("web", "bind source path does not exist: /srv/media");
      h.advance(MINUTE);
      await pass(h);
      expect(h.store.getImagePin("web")!.source).toBe("update"); // still within the grace period
      h.advance(MINUTE);
      await pass(h);
      expect(h.store.getImagePin("web")!.image_id).toBe(v1.id);
      expect(summary(h, "web").lastResult!.detail).toBe("the new version never started: bind source path does not exist: /srv/media");
    });

    it("wanfwctl update rollback goes back, and wanfwctl update can still reinstall the skipped version on purpose", async () => {
      const h = await harness();
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "web", "nginx:1");
      const v2 = h.docker.publish("nginx:1", "v2");
      await h.job.apply("web", "wanfwctl");
      await h.reconcile();

      expect(await h.job.rollback("web")).toMatchObject({ from: v2.id, to: v1.id });
      await h.reconcile();
      expect(h.docker.containers.get("wanfw_web")!.imageId).toBe(v1.id);
      expect(await h.job.apply("web", "tier1")).toMatchObject({ result: "up-to-date" }); // skipped: the web UI can't
      expect(await h.job.apply("web", "wanfwctl")).toMatchObject({ result: "applied", to: v2.id });
    });

    it("can't roll back without a previous version", async () => {
      const h = await harness();
      await deployed(h, "web", "nginx:1");
      await expect(h.job.rollback("web")).rejects.toBeInstanceOf(UpdateError);
      await expect(h.job.rollback("nope")).rejects.toMatchObject({ code: "not-found" });
    });

    it("rolls back to a previous image that was cleaned up by downloading it again", async () => {
      const h = await harness();
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "web", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      await h.job.apply("web", "wanfwctl");
      await h.reconcile();
      h.docker.images.delete(v1.id);
      h.docker.registry.set("nginx:old", v1);
      await h.job.rollback("web");
      expect(h.docker.pullCalls).toContain(`nginx@${v1.digest}`);
      expect(h.store.getImagePin("web")!.image_id).toBe(v1.id);
    });
  });

  describe("cleanup", () => {
    it("keeps the previous image 7 days after a good update, then removes it; never one still in use", async () => {
      const h = await harness();
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "web", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      await h.job.apply("web", "wanfwctl");
      await h.reconcile();
      h.advance(10 * MINUTE);
      await pass(h); // watch over: good

      h.advance(6 * DAY);
      await pass(h);
      expect(h.docker.images.has(v1.id)).toBe(true);
      h.advance(DAY);
      await pass(h);
      expect(h.docker.images.has(v1.id)).toBe(false);
    });

    it("an image another service still runs is left alone", async () => {
      const h = await harness();
      const v1 = h.docker.publish("nginx:1", "v1");
      await deployed(h, "a", "nginx:1");
      await deployed(h, "b", "nginx:1");
      h.docker.publish("nginx:1", "v2");
      await h.job.apply("a", "wanfwctl");
      await h.reconcile();
      h.advance(10 * MINUTE + 8 * DAY);
      await pass(h);
      await pass(h);
      expect(h.docker.images.has(v1.id)).toBe(true);
    });
  });

  it("forgets services that were deleted", async () => {
    const h = await harness();
    await deployed(h, "web", "nginx:1");
    await pass(h);
    expect(h.store.getUpdateState("web")).toBeDefined();
    h.services.delete("web");
    await h.reconcile();
    await pass(h);
    expect(h.store.getImagePin("web")).toBeUndefined();
    expect(h.store.getUpdateState("web")).toBeUndefined();
  });

  it("a pass that runs while a reconcile is deploying a new service keeps that service's pin", async () => {
    const h = await harness();
    await deployed(h, "web", "nginx:1");
    h.docker.buildLocal("puppy-points:latest", "v1");
    // The updater runs on its own timer, so a pass can land mid-reconcile:
    // here, right after the new service's pin is written.
    const create = h.docker.createContainer.bind(h.docker);
    h.docker.createContainer = async (options) => {
      if (options.name === "wanfw_puppy") await h.job.kick();
      return create(options);
    };
    await deployed(h, "puppy", "puppy-points:latest");
    expect(h.store.getImagePin("puppy")).toBeDefined();
    const v1 = h.docker.containers.get("wanfw_puppy")!.imageId;

    h.docker.buildLocal("puppy-points:latest", "v2");
    await h.reconcile();
    expect(h.docker.containers.get("wanfw_puppy")!.imageId).toBe(v1); // a rebuild doesn't leak in
  });

  describe("Docker's containerd image store (local builds have digests too)", () => {
    it("a local build is treated as one once the registry says it doesn't have it, and a rebuild waits for you", async () => {
      const h = await harness();
      h.docker.imageStore = "containerd";
      const v1 = h.docker.buildLocal("puppy-points:latest", "v1");
      await deployed(h, "puppy", "puppy-points:latest");
      await pass(h);
      expect(summary(h, "puppy")).toMatchObject({ summary: "up-to-date", localOnly: true });
      expect(summary(h, "puppy").checkError).toBeUndefined();
      expect(h.docker.registryCalls).toEqual(["puppy-points:latest"]);

      const v2 = h.docker.buildLocal("puppy-points:latest", "v2");
      h.advance(MINUTE);
      await pass(h);
      await h.reconcile();
      expect(h.docker.containers.get("wanfw_puppy")!.imageId).toBe(v1);
      expect(summary(h, "puppy")).toMatchObject({ summary: "update-available", available: { imageId: v2, local: true } });

      h.advance(30 * DAY);
      await pass(h);
      expect(h.docker.registryCalls).toHaveLength(1); // not asked again on its own
    });

    it("an image from a registry is still checked and updated", async () => {
      const h = await harness();
      h.docker.imageStore = "containerd";
      const v1 = h.docker.publish("linuxserver/jellyfin:latest", "v1");
      await deployed(h, "jellyfin", "linuxserver/jellyfin:latest");
      await pass(h);
      expect(summary(h, "jellyfin")).toMatchObject({ summary: "up-to-date", localOnly: false });
      expect(h.docker.containers.get("wanfw_jellyfin")!.imageId).toBe(v1.id);

      const v2 = h.docker.publish("linuxserver/jellyfin:latest", "v2");
      h.advance(DAY);
      await pass(h);
      expect(summary(h, "jellyfin")).toMatchObject({ summary: "update-available", available: { digest: v2.digest } });
      await h.job.apply("jellyfin", "wanfwctl");
      await h.reconcile();
      expect(h.docker.containers.get("wanfw_jellyfin")!.imageId).toBe(v2.id);
    });

    it("a broken rebuild installed automatically can still be rolled back (the old build keeps wanfw's name)", async () => {
      const h = await harness();
      h.docker.imageStore = "containerd";
      const v1 = h.docker.buildLocal("puppy-points:latest", "v1");
      await deployed(h, "puppy", "puppy-points:latest", { mode: "auto" });
      await pass(h);
      const v2 = h.docker.buildLocal("puppy-points:latest", "v2");
      h.advance(MINUTE);
      await pass(h);
      expect(h.docker.containers.get("wanfw_puppy")!.imageId).toBe(v2);
      expect((await h.docker.inspectImage("wanfw-pin/puppy:previous"))?.id).toBe(v1);

      await h.job.rollback("puppy");
      await h.reconcile();
      expect(h.docker.containers.get("wanfw_puppy")!.imageId).toBe(v1);
      expect((await h.docker.inspectImage("wanfw-pin/puppy:current"))?.id).toBe(v1);
    });

    it("wanfw's names go away with the service, and with an old previous image", async () => {
      const h = await harness();
      h.docker.imageStore = "containerd";
      const v1 = h.docker.publish("nginx:latest", "v1");
      await deployed(h, "web", "nginx:latest", { mode: "auto" });
      h.docker.publish("nginx:latest", "v2");
      await h.job.apply("web", "wanfwctl");
      await h.reconcile();
      h.advance(11 * MINUTE);
      await pass(h);
      expect((await h.docker.inspectImage("wanfw-pin/web:previous"))?.id).toBe(v1.id);
      h.advance(8 * DAY);
      await pass(h);
      expect(await h.docker.inspectImage(v1.id)).toBeUndefined();

      h.services.delete("web");
      await h.reconcile();
      await pass(h);
      expect(await h.docker.inspectImage("wanfw-pin/web:current")).toBeUndefined();
    });

    it("a manual check asks the registry again, so an image pushed later is checked from then on", async () => {
      const h = await harness();
      h.docker.imageStore = "containerd";
      const v1 = h.docker.buildLocal("localhost:5000/app:latest", "v1");
      await deployed(h, "app", "localhost:5000/app:latest");
      await pass(h);
      expect(summary(h, "app").localOnly).toBe(true);

      h.docker.registry.set("localhost:5000/app:latest", { id: v1, digest: v1 }); // docker push
      const [status] = await h.job.check("app");
      expect(status).toMatchObject({ summary: "up-to-date", localOnly: false });
      expect(h.docker.registryCalls).toHaveLength(2);
    });
  });

  it("writes updates.json for the web UI", async () => {
    const h = await harness();
    await deployed(h, "web", "nginx:1");
    await pass(h);
    const dir = (h.store as unknown as { db: { name: string } }).db.name.replace(/\/state\.sqlite3$/, "");
    const doc = JSON.parse(await readFile(join(dir, "updates.json"), "utf8"));
    expect(doc.services).toEqual([expect.objectContaining({ serviceId: "web", ref: "nginx:1", summary: "up-to-date" })]);
    expect(typeof doc.timeZone).toBe("string");
  });
});
