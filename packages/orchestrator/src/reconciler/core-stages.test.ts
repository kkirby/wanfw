import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../state-store/store.js";
import { buildLoadStage, buildResolveStage } from "./core-stages.js";
import { serviceErrors, type ReconcileRunContext } from "./types.js";

describe("core reconciler stages", () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(() => {
    stores.splice(0).forEach((s) => s.close());
    dirs.splice(0).forEach((d) => rm(d, { recursive: true, force: true }).catch(() => {}));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "wanfw-recstage-"));
    dirs.push(dir);
    return dir;
  }

  it("load stage succeeds on an empty desired-state dir and populates ctx.desiredState", async () => {
    const desiredDir = await tempDir();
    await mkdir(join(desiredDir, "services"), { recursive: true });
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store: null as unknown as StateStore });
    const ctx: ReconcileRunContext = {};
    const result = await stage.run(ctx);
    expect(result.ok).toBe(true);
    expect(ctx.desiredState).toBeDefined();
  });

  it("load stage updates the roles holder with the framework doc's current role bindings, read live by T4.3's DNS broker", async () => {
    const desiredDir = await tempDir();
    await mkdir(join(desiredDir, "services"), { recursive: true });
    const dbDir = await tempDir();
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    store.setFrameworkDoc({
      kind: "Framework",
      schemaVersion: 1,
      metadata: { id: "framework" },
      spec: {
        domain: "example.tld",
        deploymentMode: "subdomain",
        acmeEmail: "ops@example.tld",
        roles: { networkProvider: "network-bridge", proxyEngine: "proxy-caddy", dnsProvider: "dns-namecheap" },
      },
    });
    const rolesHolder = { roles: {} };
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store, rolesHolder });
    await stage.run({});
    expect(rolesHolder.roles).toEqual({ networkProvider: "network-bridge", proxyEngine: "proxy-caddy", dnsProvider: "dns-namecheap" });
  });

  it("load stage clears the roles holder back to {} when the framework doc disappears", async () => {
    const desiredDir = await tempDir();
    await mkdir(join(desiredDir, "services"), { recursive: true });
    const rolesHolder = { roles: { dnsProvider: "dns-namecheap" } };
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store: null as unknown as StateStore, rolesHolder });
    await stage.run({});
    expect(rolesHolder.roles).toEqual({});
  });

  it("load stage syncs the ipam macvlan range from framework.spec.network.macvlan on every load (T5.1)", async () => {
    const desiredDir = await tempDir();
    await mkdir(join(desiredDir, "services"), { recursive: true });
    const dbDir = await tempDir();
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    store.setFrameworkDoc({
      kind: "Framework",
      schemaVersion: 1,
      metadata: { id: "framework" },
      spec: {
        domain: "example.tld",
        deploymentMode: "subdomain",
        acmeEmail: "ops@example.tld",
        roles: { networkProvider: "network-macvlan", proxyEngine: "proxy-caddy" },
        network: { lanInterface: "eth0", macvlan: { parent: "eth0", reservedCidr: "192.168.1.240/29", gateway: "192.168.1.241" } },
      },
    });
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store });
    await stage.run({});
    expect(store.getIpamRange("macvlan")).toEqual({ id: "macvlan", cidr: "192.168.1.240/29", gateway: "192.168.1.241" });
  });

  it("load stage leaves the ipam macvlan range untouched when no framework.spec.network.macvlan is configured", async () => {
    const desiredDir = await tempDir();
    await mkdir(join(desiredDir, "services"), { recursive: true });
    const dbDir = await tempDir();
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store });
    await stage.run({});
    expect(store.getIpamRange("macvlan")).toBeUndefined();
  });

  it("load stage warns once when a stale wanfw_desired/framework.json file exists (T5.3 cutover)", async () => {
    const desiredDir = await tempDir();
    await mkdir(join(desiredDir, "services"), { recursive: true });
    await writeFile(join(desiredDir, "framework.json"), JSON.stringify({ stale: true }));
    const warnings: string[] = [];
    const log = { info: () => {}, warn: (msg: string) => warnings.push(msg), error: () => {} };
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store: null as unknown as StateStore, log: log as never });
    await stage.run({});
    await stage.run({});
    expect(warnings).toHaveLength(1); // warned once, not on every reconcile
    expect(warnings[0]).toContain("wanfw_desired/framework.json exists but is ignored");
  });

  it("an invalid SERVICE document fails only that service, and marks GC unsafe for the run", async () => {
    const desiredDir = await tempDir();
    await mkdir(join(desiredDir, "services"), { recursive: true });
    await writeFile(join(desiredDir, "services", "bad.json"), JSON.stringify({ kind: "Service" }));
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store: null as unknown as StateStore });
    const ctx: ReconcileRunContext = {};
    const result = await stage.run(ctx);
    expect(result.ok).toBe(true);
    expect(serviceErrors(ctx).get("bad")?.stage).toBe("load");
    expect(ctx.unloadableServiceIds).toEqual(new Set(["bad"]));
    expect(ctx.gcUnsafe).toBe(true);
  });

  it("an unreadable services directory is fatal -- never treated as 'zero services' (which would GC every container)", async () => {
    const desiredDir = await tempDir();
    await writeFile(join(desiredDir, "services"), "not a directory");
    const stage = buildLoadStage({ desiredDir, bundlesDir: "", store: null as unknown as StateStore });
    const ctx: ReconcileRunContext = {};
    const result = await stage.run(ctx);
    expect(result.ok).toBe(false);
    expect(result.error?.stage).toBe("load");
    expect(ctx.gcUnsafe).toBe(true);
  });

  it("resolve stage passes through when there is no framework document yet", async () => {
    const dbDir = await tempDir();
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    const stage = buildResolveStage({ desiredDir: "", bundlesDir: await tempDir(), store });
    const result = await stage.run({ desiredState: { services: new Map(), pluginConfigs: new Map(), errors: [] } });
    expect(result.ok).toBe(true);
  });

  it("resolve stage fails with a structured, plugin-attributed error when dependencies don't resolve", async () => {
    const dbDir = await tempDir();
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    const bundlesDir = await tempDir();

    const stage = buildResolveStage({ desiredDir: "", bundlesDir, store });
    const ctx: ReconcileRunContext = {
      desiredState: {
        services: new Map(),
        pluginConfigs: new Map(),
        errors: [],
        framework: {
          kind: "Framework",
          id: "framework",
          spec: { deploymentMode: "subdomain", roles: { networkProvider: "never-trusted" } },
          schemaVersion: 1,
          sourcePath: "framework.json",
        },
      },
    };
    const result = await stage.run(ctx);
    expect(result.ok).toBe(false);
    expect(result.error?.stage).toBe("resolve");
    expect(result.error?.plugin).toBe("never-trusted");
  });
});
