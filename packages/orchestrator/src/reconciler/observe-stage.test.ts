import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../state-store/store.js";
import { FakeDockerClient } from "../execute/fake-docker-client.js";
import { ensureContainer, ensureNetwork, ensureVolume } from "../execute/ensure.js";
import { buildObserveStage } from "./observe-stage.js";
import type { DesiredState, LoadedDocument } from "../desired-state/index.js";
import { recordServiceError, type ReconcileRunContext } from "./types.js";
import type { RouteCert } from "../certs/routing.js";

function planGraphWith(routeCerts: RouteCert[]) {
  return {
    servicePlans: {},
    routes: [],
    certRequirements: { mode: "per-service", modeChosen: true, certs: [], unissuable: [] },
    routeCerts,
  };
}

function frameworkDoc(): LoadedDocument {
  return {
    kind: "Framework",
    id: "framework",
    spec: { domain: "example.tld", deploymentMode: "subdomain", acmeEmail: "ops@example.tld", roles: {} },
    schemaVersion: 1,
    sourcePath: "framework.json",
  };
}

function serviceDoc(id: string, removeVolumesOnDelete = false): LoadedDocument {
  return {
    kind: "Service",
    id,
    spec: {
      deploy: { plugin: "deploy-docker" },
      expose: { hostname: `${id}.example.tld`, backendPort: 80, backendProtocol: "http", removeVolumesOnDelete },
    },
    schemaVersion: 1,
    sourcePath: `services/${id}.json`,
  };
}

describe("OBSERVE stage (T3.9)", () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(() => {
    stores.splice(0).forEach((s) => s.close());
    dirs.splice(0).forEach((d) => rm(d, { recursive: true, force: true }).catch(() => {}));
  });

  async function makeStore(): Promise<StateStore> {
    const dbDir = await mkdtemp(join(tmpdir(), "wanfw-observestage-"));
    dirs.push(dbDir);
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    return store;
  }

  async function makeStatusDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "wanfw-observestatus-"));
    dirs.push(dir);
    return dir;
  }

  it("removing a service from desired state GCs every labeled object for it: container, network, and (opted-in) volume", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();

    await ensureNetwork(docker, "wanfw_svc_kavita", { service: "kavita", plan: "p0" });
    await ensureVolume(docker, "wanfw_kavita_config", { service: "kavita", plan: "p0", removeVolumesOnDelete: true });
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });

    // kavita no longer in desired state -- simulates the service doc being deleted.
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    const result = await stage.run({ desiredState } as unknown as ReconcileRunContext);

    expect(result.ok).toBe(true);
    expect(docker.containers.has("wanfw_kavita")).toBe(false);
    expect(docker.networks.has("wanfw_svc_kavita")).toBe(false);
    expect(docker.volumes.has("wanfw_kavita_config")).toBe(false);
  });

  it("volumes survive GC by default (removeVolumesOnDelete not set)", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();

    await ensureNetwork(docker, "wanfw_svc_kavita", { service: "kavita", plan: "p0" });
    await ensureVolume(docker, "wanfw_kavita_config", { service: "kavita", plan: "p0" }); // no removeVolumesOnDelete
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });

    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    await stage.run({ desiredState } as unknown as ReconcileRunContext);

    expect(docker.containers.has("wanfw_kavita")).toBe(false); // container still GC'd
    expect(docker.networks.has("wanfw_svc_kavita")).toBe(false); // network still GC'd
    expect(docker.volumes.has("wanfw_kavita_config")).toBe(true); // volume data kept
  });

  it("GCs plugin-status docs for plugins no longer trusted, keeping trusted ones (status.report projection lifecycle)", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();

    store.insertTrustRecord({
      plugin_id: "still-trusted",
      version: "0.1.0",
      sha256: "abc",
      granted_caps_json: "[]",
      sig: "sig",
      created_at: new Date().toISOString(),
    });
    const { writePluginStatus, listPluginStatuses } = await import("../status/plugin-status.js");
    const statusOf = (pluginId: string) => ({
      pluginId,
      receivedAt: new Date().toISOString(),
      status: { type: "deploy", phase: "ok" } as const,
    });
    await writePluginStatus(statusDir, statusOf("still-trusted"));
    await writePluginStatus(statusDir, statusOf("untrusted-now"));

    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    await stage.run({ desiredState } as unknown as ReconcileRunContext);

    const remaining = await listPluginStatuses(statusDir);
    expect(remaining.map((d) => d.pluginId)).toEqual(["still-trusted"]);
  });

  it("unlabeled bystander containers are never touched by GC", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    docker.addBystanderContainer("some-other-app");

    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    await stage.run({ desiredState } as unknown as ReconcileRunContext);

    expect(docker.containers.has("some-other-app")).toBe(true);
  });

  it("a core-authority object (wanfw.core=true, no wanfw.service label -- e.g. the managed proxy, §8.4/ADR-9) survives GC every pass", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureNetwork(docker, "wanfw_exposure", { plan: "p0", core: true });
    await ensureContainer(docker, "wanfw-proxy", { image: "caddy:2" }, { plan: "p0", core: true });

    // No services in desired state at all -- if the proxy were mistakenly
    // service-scoped it would be GC'd here, since GC only spares objects
    // whose wanfw.service label matches something in desiredServiceIds.
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    await stage.run({ desiredState } as unknown as ReconcileRunContext);

    expect(docker.containers.has("wanfw-proxy")).toBe(true);
    expect(docker.networks.has("wanfw_exposure")).toBe(true);
  });

  it("a still-desired service is left alone (zero GC) and gets a live status doc", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });

    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    await stage.run({ desiredState } as unknown as ReconcileRunContext);

    expect(docker.containers.has("wanfw_kavita")).toBe(true);
    const raw = await readFile(join(statusDir, "services", "kavita.json"), "utf8");
    const doc = JSON.parse(raw);
    expect(doc.serviceId).toBe("kavita");
    expect(doc.endpoints).toEqual(["kavita.example.tld"]);
    expect(doc.certNotAfter).toBeNull();
    // The real container name is surfaced so tier1's logs/stats calls never
    // have to guess the wanfw_<id> naming convention.
    expect(doc.containerName).toBe("wanfw_kavita");
  });

  it("shows the cert actually serving the service: preferred, its expiry, and that it's trusted", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });
    await docker.startContainer(docker.containers.get("wanfw_kavita")!.id);

    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    const routeCerts: RouteCert[] = [
      { serviceId: "kavita", hostname: "kavita.example.tld", preferred: "svc-kavita", source: "preferred", certName: "svc-kavita", notAfter: "2027-06-30T00:00:00.000Z" },
    ];
    await stage.run({ desiredState, planGraph: planGraphWith(routeCerts) } as unknown as ReconcileRunContext);

    const doc = JSON.parse(await readFile(join(statusDir, "services", "kavita.json"), "utf8"));
    expect(doc.phase).toBe("live");
    expect(doc.certNotAfter).toBe("2027-06-30T00:00:00.000Z");
    expect(doc.cert).toEqual({ source: "preferred", name: "svc-kavita", preferred: "svc-kavita", notAfter: "2027-06-30T00:00:00.000Z" });
  });


  it("a service served only by Caddy's internal CA is degraded, with its own cert's issuance error", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });
    await docker.startContainer(docker.containers.get("wanfw_kavita")!.id);

    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({
      store,
      docker,
      statusDir,
      readRenewalState: (name) =>
        name === "svc-kavita"
          ? { consecutiveFailures: 2, lastAttemptAt: "2026-07-01T00:00:00Z", lastError: { code: "invoke_error", message: "rate limited" } }
          : { consecutiveFailures: 0 },
    });
    const routeCerts: RouteCert[] = [{ serviceId: "kavita", hostname: "kavita.example.tld", preferred: "svc-kavita", source: "internal" }];
    await stage.run({ desiredState, planGraph: planGraphWith(routeCerts) } as unknown as ReconcileRunContext);

    const doc = JSON.parse(await readFile(join(statusDir, "services", "kavita.json"), "utf8"));
    expect(doc.phase).toBe("degraded");
    expect(doc.certNotAfter).toBeNull();
    expect(doc.lastError).toEqual({ stage: "certs", message: "no trusted certificate yet -- issuing svc-kavita failed: rate limited" });
  });


  it("a service waiting for approval isn't blamed on its missing cert (the cert is a consequence, not the cause)", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const gateSnapshot = new Map([
      ["kavita", { serviceId: "kavita", tier: "powerful" as const, projectionHash: "h", humanRendering: "x", approved: false, banners: [] }],
    ]);
    const stage = buildObserveStage({ store, docker, statusDir });
    const routeCerts: RouteCert[] = [{ serviceId: "kavita", hostname: "kavita.example.tld", preferred: "svc-kavita", source: "internal" }];
    await stage.run({ desiredState, gateSnapshot, planGraph: planGraphWith(routeCerts) } as unknown as ReconcileRunContext);

    const doc = JSON.parse(await readFile(join(statusDir, "services", "kavita.json"), "utf8"));
    expect(doc.phase).toBe("pending-approval");
    expect(doc.lastError).toBeUndefined();
  });


  it("a service served by a fallback cert (e.g. the old combined cert, mid-migration) stays live", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });
    await docker.startContainer(docker.containers.get("wanfw_kavita")!.id);

    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const routeCerts: RouteCert[] = [
      { serviceId: "kavita", hostname: "kavita.example.tld", preferred: "svc-kavita", source: "fallback", certName: "wildcard", notAfter: "2026-12-01T00:00:00.000Z" },
    ];
    await buildObserveStage({ store, docker, statusDir }).run({ desiredState, planGraph: planGraphWith(routeCerts) } as unknown as ReconcileRunContext);

    const doc = JSON.parse(await readFile(join(statusDir, "services", "kavita.json"), "utf8"));
    expect(doc.phase).toBe("live");
    expect(doc.cert).toMatchObject({ source: "fallback", name: "wildcard", preferred: "svc-kavita" });
  });


  it("does not propagate a renewal degradedReason to a service whose hostname isn't among the required names", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });

    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    const ctx = {
      desiredState,
      planGraph: { servicePlans: {}, routes: [], certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [] },
      degradedReason: { stage: "renewal", message: "cert 'wildcard' has fewer than 7 days remaining" },
    } as unknown as ReconcileRunContext;
    await stage.run(ctx);

    const raw = await readFile(join(statusDir, "services", "kavita.json"), "utf8");
    expect(JSON.parse(raw).lastError).toBeUndefined();
  });

  it("does not propagate a degradedReason from a non-renewal stage as a service's lastError", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });

    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    const ctx = {
      desiredState,
      planGraph: { servicePlans: {}, routes: [], certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [] },
      degradedReason: { stage: "plan", plugin: "network-macvlan", message: "unrelated plan-stage problem" },
    } as unknown as ReconcileRunContext;
    await stage.run(ctx);

    const raw = await readFile(join(statusDir, "services", "kavita.json"), "utf8");
    expect(JSON.parse(raw).lastError).toBeUndefined();
  });

  it("a service parked pending approval gets phase 'pending-approval' in its status doc", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();

    const services = new Map([["kavita", serviceDoc("kavita")]]);
    const desiredState: DesiredState = { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] };
    const gateSnapshot = new Map([
      ["kavita", { serviceId: "kavita", tier: "powerful" as const, projectionHash: "h", humanRendering: "x", approved: false, banners: [] }],
    ]);
    const stage = buildObserveStage({ store, docker, statusDir });
    await stage.run({ desiredState, gateSnapshot } as unknown as ReconcileRunContext);

    const raw = await readFile(join(statusDir, "services", "kavita.json"), "utf8");
    expect(JSON.parse(raw).phase).toBe("pending-approval");
  });

  it("journals every GC removal", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });

    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const stage = buildObserveStage({ store, docker, statusDir });
    await stage.run({ desiredState } as unknown as ReconcileRunContext);

    const rows = store.listJournal("observe");
    expect(rows.some((r) => r.step === "gc:container:wanfw_kavita")).toBe(true);
  });

  it("removes the stale status doc for a service that left desired state", async () => {
    const store = await makeStore();
    const statusDir = await makeStatusDir();
    const docker = new FakeDockerClient();
    await ensureContainer(docker, "wanfw_kavita", { image: "kavita/kavita:latest" }, { service: "kavita", plan: "p0" });

    const stageWithService = buildObserveStage({ store, docker, statusDir });
    const services = new Map([["kavita", serviceDoc("kavita")]]);
    await stageWithService.run({
      desiredState: { framework: frameworkDoc(), services, pluginConfigs: new Map(), errors: [] },
    } as unknown as ReconcileRunContext);
    await expect(readFile(join(statusDir, "services", "kavita.json"), "utf8")).resolves.toBeDefined();

    // kavita removed from desired state on the next reconcile
    await stageWithService.run({
      desiredState: { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] },
    } as unknown as ReconcileRunContext);

    await expect(readFile(join(statusDir, "services", "kavita.json"), "utf8")).rejects.toThrow();
  });

  describe("truthful status + safe GC (per-service isolation)", () => {
    async function readStatus(statusDir: string, id: string) {
      return JSON.parse(await readFile(join(statusDir, "services", `${id}.json`), "utf8"));
    }

    async function withContainer(docker: FakeDockerClient, id: string) {
      await ensureNetwork(docker, `wanfw_svc_${id}`, { service: id, plan: "p" });
      await ensureContainer(docker, `wanfw_${id}`, { image: `${id}:1`, networks: [`wanfw_svc_${id}`] }, { service: id, plan: "p" });
    }

    it("a service that failed a stage this run shows phase error with that stage's real message", async () => {
      const store = await makeStore();
      const statusDir = await makeStatusDir();
      const docker = new FakeDockerClient();
      await withContainer(docker, "jellyfin");
      const ctx: ReconcileRunContext = {
        desiredState: { framework: frameworkDoc(), services: new Map([["jellyfin", serviceDoc("jellyfin")]]), pluginConfigs: new Map(), errors: [] },
      };
      recordServiceError(ctx, { serviceId: "jellyfin", stage: "validate", plugin: "deploy-docker", message: "device /dev/sda is outside the granted scope" });
      await buildObserveStage({ store, docker, statusDir }).run(ctx);
      expect(await readStatus(statusDir, "jellyfin")).toMatchObject({
        phase: "error",
        lastError: { stage: "validate", plugin: "deploy-docker", message: "device /dev/sda is outside the granted scope" },
      });
    });

    it("a crash-looping or non-zero-exited container is an error with its exit code -- not 'reconciling'; unhealthy is degraded", async () => {
      const store = await makeStore();
      const statusDir = await makeStatusDir();
      const docker = new FakeDockerClient();
      for (const id of ["crashy", "exited", "sick"]) await withContainer(docker, id);
      docker.setContainerState("wanfw_crashy", "restarting", { restartCount: 7, exitCode: 137 });
      docker.setContainerState("wanfw_exited", "exited", { exitCode: 2 });
      docker.setContainerState("wanfw_sick", "running", { health: "unhealthy" });
      const ctx: ReconcileRunContext = {
        desiredState: {
          framework: frameworkDoc(),
          services: new Map(["crashy", "exited", "sick"].map((id) => [id, serviceDoc(id)])),
          pluginConfigs: new Map(),
          errors: [],
        },
      };
      await buildObserveStage({ store, docker, statusDir }).run(ctx);
      expect(await readStatus(statusDir, "crashy")).toMatchObject({ phase: "error", lastError: { message: expect.stringMatching(/restarting \(restarted 7 time\(s\), last exit code 137\)/) } });
      expect(await readStatus(statusDir, "exited")).toMatchObject({ phase: "error", lastError: { message: "container exited with code 2" } });
      expect(await readStatus(statusDir, "sick")).toMatchObject({ phase: "degraded", container: { health: "unhealthy" } });
    });

    it("never garbage-collects a service whose document merely failed to load, and still writes its status", async () => {
      const store = await makeStore();
      const statusDir = await makeStatusDir();
      const docker = new FakeDockerClient();
      await withContainer(docker, "broken");
      const ctx: ReconcileRunContext = {
        desiredState: { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] },
        unloadableServiceIds: new Set(["broken"]),
        gcUnsafe: true,
      };
      recordServiceError(ctx, { serviceId: "broken", stage: "load", message: "broken.json: spec invalid" });
      await buildObserveStage({ store, docker, statusDir }).run(ctx);
      expect(docker.containers.has("wanfw_broken")).toBe(true);
      expect(await readStatus(statusDir, "broken")).toMatchObject({ phase: "error", lastError: { stage: "load" } });
    });

    it("skips all GC when desired state didn't fully load (gcUnsafe), even for genuinely orphaned objects", async () => {
      const store = await makeStore();
      const statusDir = await makeStatusDir();
      const docker = new FakeDockerClient();
      await withContainer(docker, "orphan");
      const ctx: ReconcileRunContext = {
        desiredState: { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] },
        gcUnsafe: true,
      };
      await buildObserveStage({ store, docker, statusDir }).run(ctx);
      expect(docker.containers.has("wanfw_orphan")).toBe(true);
    });

    it("runs as a finally stage", () => {
      expect(buildObserveStage({ store: undefined as never, docker: new FakeDockerClient(), statusDir: "" }).finally).toBe(true);
    });

    it("delete-with-volumes: a tombstone removes the deleted service's volumes created before it, and keeps any newer ones", async () => {
      const store = await makeStore();
      const statusDir = await makeStatusDir();
      const desiredDir = await makeStatusDir();
      const docker = new FakeDockerClient();
      const now = Date.now();
      const labels = { "wanfw.managed": "true", "wanfw.service": "kavita", "wanfw.removeVolumesOnDelete": "false" };
      await docker.createVolume("wanfw_kavita_old", labels);
      docker.volumes.get("wanfw_kavita_old")!.createdAt = new Date(now - 3600_000).toISOString(); // before the delete
      await docker.createVolume("wanfw_kavita_new", labels);
      docker.volumes.get("wanfw_kavita_new")!.createdAt = new Date(now).toISOString(); // after it (re-created service)
      await mkdir(join(desiredDir, "tombstones"), { recursive: true });
      await writeFile(
        join(desiredDir, "tombstones", "kavita.json"),
        JSON.stringify({ serviceId: "kavita", removeVolumes: true, at: new Date(now - 60_000).toISOString() }),
      );

      const ctx: ReconcileRunContext = {
        desiredState: { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] },
      };
      await buildObserveStage({ store, docker, statusDir, desiredDir }).run(ctx);
      expect(docker.volumes.has("wanfw_kavita_old")).toBe(false);
      expect(docker.volumes.has("wanfw_kavita_new")).toBe(true);
    });
  });
});
