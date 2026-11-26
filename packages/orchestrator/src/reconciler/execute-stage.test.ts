import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../state-store/store.js";
import { FakeDockerClient } from "../execute/fake-docker-client.js";
import { buildExecuteStage } from "./execute-stage.js";
import { buildObserveStage } from "./observe-stage.js";
import type { GatedService } from "./gate-stage.js";
import type { DesiredState, LoadedDocument } from "../desired-state/index.js";
import type { PlanGraph } from "./plan-stage.js";
import { serviceErrors, type ReconcileRunContext } from "./types.js";

function frameworkDoc(): LoadedDocument {
  return {
    kind: "Framework",
    id: "framework",
    spec: { domain: "example.tld", deploymentMode: "subdomain", acmeEmail: "ops@example.tld", roles: {} },
    schemaVersion: 1,
    sourcePath: "framework.json",
  };
}

function serviceDoc(id: string): LoadedDocument {
  return {
    kind: "Service",
    id,
    spec: { deploy: { plugin: "deploy-docker", image: "x" }, expose: { hostname: `${id}.example.tld`, backendPort: 80 } },
    schemaVersion: 1,
    sourcePath: `services/${id}.json`,
  };
}

describe("EXECUTE stage (T3.8)", () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(() => {
    stores.splice(0).forEach((s) => s.close());
    dirs.splice(0).forEach((d) => rm(d, { recursive: true, force: true }).catch(() => {}));
  });

  async function makeStore(): Promise<StateStore> {
    const dbDir = await mkdtemp(join(tmpdir(), "wanfw-executestage-"));
    dirs.push(dbDir);
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    return store;
  }

  it("creates network + container on the first reconcile, and every step is a no-op on the second (idempotency)", async () => {
    const store = await makeStore();
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const planGraph: PlanGraph = {
      servicePlans: { jellyfin: { image: "jellyfin/jellyfin:10.9.11", env: { TZ: "UTC" } } },
      routes: [],
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
    };
    const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "wanfw_certs", proxycfgVolumeName: "wanfw_proxycfg" });

    const ctx1 = { desiredState, planGraph } as unknown as ReconcileRunContext;
    const first = await stage.run(ctx1);
    expect(first.ok).toBe(true);
    expect(docker.containers.has("wanfw_jellyfin")).toBe(true);
    expect(docker.networks.has("wanfw_svc_jellyfin")).toBe(true);
    const firstRows = store.listJournal(ctx1.executedPlanId as string);
    expect(firstRows.some((r) => JSON.parse(r.result).changed === true)).toBe(true);

    const ctx2 = { desiredState, planGraph } as unknown as ReconcileRunContext;
    const second = await stage.run(ctx2);
    expect(second.ok).toBe(true);
    expect(docker.containers.size).toBe(1); // still exactly one, not recreated

    const secondRows = store.listJournal(ctx2.executedPlanId as string);
    expect(secondRows.length).toBeGreaterThan(0);
    for (const row of secondRows) {
      expect(JSON.parse(row.result).changed).toBe(false); // second reconcile is all no-ops
    }
  });

  it("journals every step with (planId, step, result)", async () => {
    const store = await makeStore();
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const planGraph: PlanGraph = {
      servicePlans: { jellyfin: { image: "jellyfin/jellyfin:10.9.11" } },
      routes: [],
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
    };
    const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "wanfw_certs", proxycfgVolumeName: "wanfw_proxycfg" });
    const ctx = { desiredState, planGraph } as unknown as ReconcileRunContext;
    await stage.run(ctx);

    const planId = ctx.executedPlanId as string;
    expect(planId).toBeTruthy();
    const rows = store.listJournal(planId);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.plan_id === planId)).toBe(true);
    expect(rows.some((r) => r.step.startsWith("ensureNetwork"))).toBe(true);
    expect(rows.some((r) => r.step.startsWith("ensureContainer"))).toBe(true);
  });

  it("a service parked by GATE (approved: false) is skipped, journaled, but does not fail the stage", async () => {
    const store = await makeStore();
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const planGraph: PlanGraph = {
      servicePlans: { jellyfin: { image: "jellyfin/jellyfin:10.9.11", devices: ["/dev/dri/renderD128"] } },
      routes: [],
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
    };
    const gateSnapshot = new Map<string, GatedService>([
      ["jellyfin", { serviceId: "jellyfin", tier: "powerful", projectionHash: "h", humanRendering: "x", approved: false, banners: [] }],
    ]);
    const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "wanfw_certs", proxycfgVolumeName: "wanfw_proxycfg" });
    const result = await stage.run({ desiredState, planGraph, gateSnapshot } as unknown as ReconcileRunContext);

    expect(result.ok).toBe(true);
    expect(docker.containers.has("wanfw_jellyfin")).toBe(false);
  });

  it("an approved service in the gate snapshot proceeds to EXECUTE", async () => {
    const store = await makeStore();
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const planGraph: PlanGraph = {
      servicePlans: { jellyfin: { image: "jellyfin/jellyfin:10.9.11", devices: ["/dev/dri/renderD128"] } },
      routes: [],
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
    };
    const gateSnapshot = new Map<string, GatedService>([
      ["jellyfin", { serviceId: "jellyfin", tier: "powerful", projectionHash: "h", humanRendering: "x", approved: true, banners: [] }],
    ]);
    const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "wanfw_certs", proxycfgVolumeName: "wanfw_proxycfg" });
    const result = await stage.run({ desiredState, planGraph, gateSnapshot } as unknown as ReconcileRunContext);

    expect(result.ok).toBe(true);
    expect(docker.containers.has("wanfw_jellyfin")).toBe(true);
  });

  it("simulated crash mid-plan (docker error partway through) converges cleanly on the next reconcile", async () => {
    const store = await makeStore();
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const planGraph: PlanGraph = {
      servicePlans: { jellyfin: { image: "jellyfin/jellyfin:10.9.11" } },
      routes: [],
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
    };
    const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "wanfw_certs", proxycfgVolumeName: "wanfw_proxycfg" });

    // Simulate a "crash": force createContainer to throw once, as if the
    // process died mid-syscall. The stage should fail this run (journal
    // shows the error) without leaving partial in-memory state that blocks
    // the next run.
    const originalCreate = docker.createContainer.bind(docker);
    let calls = 0;
    docker.createContainer = async (options) => {
      calls += 1;
      if (calls === 1) throw new Error("simulated crash mid-createContainer");
      return originalCreate(options);
    };

    const firstCtx = { desiredState, planGraph } as unknown as ReconcileRunContext;
    const first = await stage.run(firstCtx);
    expect(first.ok).toBe(true); // a service's own failure is recorded, not fatal to the run
    expect(serviceErrors(firstCtx).get("jellyfin")?.stage).toBe("execute");
    expect(docker.containers.has("wanfw_jellyfin")).toBe(false);

    const second = await stage.run({ desiredState, planGraph } as unknown as ReconcileRunContext);
    expect(second.ok).toBe(true);
    expect(docker.containers.has("wanfw_jellyfin")).toBe(true);
  });

  it("provisions the exposure network and the wanfw-proxy container, dual-homed onto the exposure network plus every service network (§8.4)", async () => {
    const store = await makeStore();
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    const desiredState: DesiredState = {
      framework: frameworkDoc(),
      services: new Map([["jellyfin", serviceDoc("jellyfin")]]),
      pluginConfigs: new Map(),
      errors: [],
    };
    const planGraph: PlanGraph = {
      networkPlan: {
        attachment: { network: "wanfw_exposure" },
        endpoint: { kind: "host-ports", ports: [{ containerPort: 443, hostPort: 443 }, { containerPort: 80, hostPort: 80 }] },
      },
      servicePlans: { jellyfin: { image: "jellyfin/jellyfin:10.9.11" } },
      routes: [],
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
    };
    const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "wanfw_certs", proxycfgVolumeName: "wanfw_proxycfg" });
    const result = await stage.run({ desiredState, planGraph } as unknown as ReconcileRunContext);

    expect(result.ok).toBe(true);
    expect(docker.networks.has("wanfw_exposure")).toBe(true);
    const proxy = docker.containers.get("wanfw-proxy");
    expect(proxy).toBeDefined();
    expect(proxy!.networks).toEqual(expect.arrayContaining(["wanfw_exposure", "wanfw_svc_jellyfin"]));
  });

  it("writes proxy config and reloads only after the proxy container exists (reload path exercised end to end)", async () => {
    const store = await makeStore();
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    const desiredState: DesiredState = { framework: frameworkDoc(), services: new Map(), pluginConfigs: new Map(), errors: [] };
    const planGraph: PlanGraph = {
      networkPlan: { attachment: { network: "wanfw_exposure" }, endpoint: { kind: "host-ports", ports: [{ containerPort: 443, hostPort: 443 }] } },
      servicePlans: { kavita: { image: "kavita/kavita:latest" } },
      routes: [],
      proxyRender: { filename: "Caddyfile", content: "kavita.example.tld {\n\treverse_proxy wanfw_kavita:5000\n}\n", reloadCmd: ["caddy", "reload"] },
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
    };
    const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "wanfw_certs", proxycfgVolumeName: "wanfw_proxycfg" });
    const result = await stage.run({ desiredState, planGraph } as unknown as ReconcileRunContext);

    expect(result.ok).toBe(true);
    expect(docker.execCalls).toEqual([{ containerName: "wanfw-proxy", cmd: ["caddy", "reload"] }]);
    const written = await readFile(join(proxycfgDir, "Caddyfile"), "utf8");
    expect(written).toContain("kavita.example.tld");
  });

  describe("proxy networking: stable proxy, only real networks", () => {
    const bridgePlan = {
      resources: [{ name: "wanfw_exposure", driver: "bridge" }],
      attachment: { network: "wanfw_exposure" },
      endpoint: { kind: "host-ports" as const, ports: [{ containerPort: 443, hostPort: 443 }] },
    };

    function stateWith(ids: string[]): DesiredState {
      return { framework: frameworkDoc(), services: new Map(ids.map((id) => [id, serviceDoc(id)])), pluginConfigs: new Map(), errors: [] };
    }

    function planFor(ids: string[]): PlanGraph {
      return {
        networkPlan: bridgePlan,
        servicePlans: Object.fromEntries(ids.map((id) => [id, { image: `${id}:latest` }])),
        routes: [],
        certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [],
      };
    }

    function gate(entries: Record<string, boolean>): Map<string, GatedService> {
      return new Map(
        Object.entries(entries).map(([serviceId, approved]) => [
          serviceId,
          { serviceId, tier: "powerful", projectionHash: `h-${serviceId}`, humanRendering: "", approved, banners: [] },
        ]),
      );
    }

    it("regression: a service parked pending approval doesn't break the proxy for every other service", async () => {
      const store = await makeStore();
      const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
      dirs.push(proxycfgDir);
      const docker = new FakeDockerClient();
      const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "c", proxycfgVolumeName: "p" });

      // "aaa" sorts before "jellyfin" and is parked: its network never gets created.
      const result = await stage.run({
        desiredState: stateWith(["aaa", "jellyfin"]),
        planGraph: planFor(["aaa", "jellyfin"]),
        gateSnapshot: gate({ aaa: false }),
      } as unknown as ReconcileRunContext);

      expect(result).toEqual({ ok: true });
      expect(docker.networks.has("wanfw_svc_aaa")).toBe(false);
      expect(docker.containers.get("wanfw-proxy")!.networks.sort()).toEqual(["wanfw_exposure", "wanfw_svc_jellyfin"]);
    });

    it("adding a service attaches the proxy to its network without recreating the proxy", async () => {
      const store = await makeStore();
      const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
      dirs.push(proxycfgDir);
      const docker = new FakeDockerClient();
      const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "c", proxycfgVolumeName: "p" });

      await stage.run({ desiredState: stateWith(["jellyfin"]), planGraph: planFor(["jellyfin"]) } as unknown as ReconcileRunContext);
      const proxyIdBefore = docker.containers.get("wanfw-proxy")!.id;
      await stage.run({ desiredState: stateWith(["jellyfin", "kavita"]), planGraph: planFor(["jellyfin", "kavita"]) } as unknown as ReconcileRunContext);

      const proxy = docker.containers.get("wanfw-proxy")!;
      expect(proxy.id).toBe(proxyIdBefore);
      expect(proxy.networks.sort()).toEqual(["wanfw_exposure", "wanfw_svc_jellyfin", "wanfw_svc_kavita"]);
    });

    it("removing a service detaches the proxy, and OBSERVE can then GC the service's network", async () => {
      const store = await makeStore();
      const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
      const statusDir = await mkdtemp(join(tmpdir(), "wanfw-status-"));
      dirs.push(proxycfgDir, statusDir);
      const docker = new FakeDockerClient();
      const execute = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "c", proxycfgVolumeName: "p" });
      const observe = buildObserveStage({ store, docker, statusDir });

      await execute.run({ desiredState: stateWith(["jellyfin", "kavita"]), planGraph: planFor(["jellyfin", "kavita"]) } as unknown as ReconcileRunContext);
      const proxyId = docker.containers.get("wanfw-proxy")!.id;

      const ctx = { desiredState: stateWith(["jellyfin"]), planGraph: planFor(["jellyfin"]) } as unknown as ReconcileRunContext;
      expect(await execute.run(ctx)).toEqual({ ok: true });
      expect(docker.containers.get("wanfw-proxy")!.networks).not.toContain("wanfw_svc_kavita");
      expect(await observe.run(ctx)).toEqual({ ok: true });
      expect(docker.networks.has("wanfw_svc_kavita")).toBe(false);
      expect(docker.containers.get("wanfw-proxy")!.id).toBe(proxyId);
    });

    it("OBSERVE's GC detaches a proxy that's still attached before removing the network (Docker refuses otherwise)", async () => {
      const store = await makeStore();
      const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
      const statusDir = await mkdtemp(join(tmpdir(), "wanfw-status-"));
      dirs.push(proxycfgDir, statusDir);
      const docker = new FakeDockerClient();
      const execute = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "c", proxycfgVolumeName: "p" });
      await execute.run({ desiredState: stateWith(["kavita"]), planGraph: planFor(["kavita"]) } as unknown as ReconcileRunContext);

      // The service disappears and OBSERVE runs before any EXECUTE gets to detach the proxy.
      const observe = buildObserveStage({ store, docker, statusDir });
      expect(await observe.run({ desiredState: stateWith([]) } as unknown as ReconcileRunContext)).toEqual({ ok: true });
      expect(docker.networks.has("wanfw_svc_kavita")).toBe(false);
    });
  });
});
