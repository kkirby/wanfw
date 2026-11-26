import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "./state-store/store.js";
import { FakeDockerClient } from "./execute/fake-docker-client.js";
import { EXPOSURE_NETWORK_NAME, PROXY_CONTAINER_NAME } from "./execute/proxy-container.js";
import { ensureContainer, ensureNetwork } from "./execute/ensure.js";
import { builtinConsistencyCheck, reconcileCheck, runDoctorChecks, servicesCheck, type DoctorCheck } from "./doctor.js";

function find(checks: DoctorCheck[], name: string): DoctorCheck {
  const c = checks.find((c) => c.name === name);
  if (!c) throw new Error(`no check named '${name}' in ${JSON.stringify(checks.map((c) => c.name))}`);
  return c;
}

const bridgeFramework = {
  spec: {
    domain: "example.tld",
    roles: { networkProvider: "network-bridge", proxyEngine: "proxy-caddy", dnsProvider: "dns-namecheap" },
  },
};

const macvlanFramework = {
  spec: {
    domain: "example.tld",
    roles: { networkProvider: "network-macvlan", proxyEngine: "proxy-caddy" },
    network: { macvlan: { parent: "eth0" } },
  },
};

describe("runDoctorChecks (T5.4)", () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(async () => {
    stores.splice(0).forEach((s) => s.close());
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => {})));
  });

  async function freshStore(): Promise<StateStore> {
    const dir = await mkdtemp(join(tmpdir(), "wanfw-doctor-"));
    dirs.push(dir);
    const store = new StateStore(join(dir, "state.sqlite3"));
    stores.push(store);
    return store;
  }

  it("docker-socket: pass when the socket path exists, fail when it doesn't", async () => {
    const store = await freshStore();
    const socketDir = await mkdtemp(join(tmpdir(), "wanfw-doctor-sock-"));
    dirs.push(socketDir);
    const realSocket = join(socketDir, "docker.sock");
    await writeFile(realSocket, "");

    const passChecks = await runDoctorChecks({ dockerSocketPath: realSocket, store, docker: new FakeDockerClient() });
    expect(find(passChecks, "docker-socket").status).toBe("pass");

    const failChecks = await runDoctorChecks({ dockerSocketPath: join(socketDir, "nope.sock"), store, docker: new FakeDockerClient() });
    expect(find(failChecks, "docker-socket").status).toBe("fail");
  });

  it("docker-socket: fail when no path is configured at all", async () => {
    const store = await freshStore();
    const checks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(checks, "docker-socket").status).toBe("fail");
  });

  it("framework-doc: fail (and short-circuits every other check) when no framework doc is set", async () => {
    const store = await freshStore();
    const checks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(checks, "framework-doc").status).toBe("fail");
    expect(checks.map((c) => c.name)).toEqual(["docker-socket", "pluginhost", "builtins", "framework-doc"]); // init-independent checks only
  });

  describe("builtins (orchestrator image vs pluginhost image vs trust)", () => {
    it("skips when the orchestrator image ships no built-ins of its own", async () => {
      const store = await freshStore();
      expect(await builtinConsistencyCheck({ store })).toMatchObject({ status: "skip" });
    });

    it("passes when both images agree and every trusted built-in runs this image's bytes", async () => {
      const store = await freshStore();
      store.insertTrustRecord({ plugin_id: "deploy-docker", version: "0.1.0", sha256: "aaa", granted_caps_json: "[]", sig: "s", created_at: "t" });
      const check = await builtinConsistencyCheck({
        store,
        orchestratorBuiltinShas: async () => ({ "deploy-docker": "aaa", "network-bridge": "bbb" }),
        pluginhostBuiltinShas: async () => ({ "deploy-docker": "aaa", "network-bridge": "bbb" }),
      });
      expect(check.status).toBe("pass");
    });

    it("warns, naming the plugins and the fix, when only one image was rebuilt", async () => {
      const store = await freshStore();
      const check = await builtinConsistencyCheck({
        store,
        orchestratorBuiltinShas: async () => ({ "deploy-docker": "new" }),
        pluginhostBuiltinShas: async () => ({ "deploy-docker": "old" }),
      });
      expect(check.status).toBe("warn");
      expect(check.message).toMatch(/deploy-docker/);
      expect(check.message).toMatch(/up -d --build/);
    });

    it("warns when a trusted built-in isn't running this image's bytes", async () => {
      const store = await freshStore();
      store.insertTrustRecord({ plugin_id: "dns-namecheap", version: "0.1.0", sha256: "stale", granted_caps_json: "[]", sig: "s", created_at: "t" });
      const check = await builtinConsistencyCheck({ store, orchestratorBuiltinShas: async () => ({ "dns-namecheap": "current" }) });
      expect(check.status).toBe("warn");
      expect(check.message).toMatch(/dns-namecheap/);
    });
  });

  it("framework-doc: pass once one is set", async () => {
    const store = await freshStore();
    store.setFrameworkDoc(bridgeFramework);
    const checks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(checks, "framework-doc").status).toBe("pass");
  });

  it("proxy-container: pass when running, fail when absent, fail when present but not running", async () => {
    const store = await freshStore();
    store.setFrameworkDoc(bridgeFramework);

    const noneChecks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(noneChecks, "proxy-container").status).toBe("fail");

    const runningDocker = new FakeDockerClient();
    // wanfw.managed=true matches how EXECUTE really labels the proxy
    // (ensure.ts baseLabels) -- the fake's findManagedContainerByName
    // filters on it like the real client's Docker API query does.
    runningDocker.containers.set(PROXY_CONTAINER_NAME, {
      id: "1",
      name: PROXY_CONTAINER_NAME,
      labels: { "wanfw.managed": "true" },
      networks: [],
      state: "running",
    });
    const runningChecks = await runDoctorChecks({ store, docker: runningDocker });
    expect(find(runningChecks, "proxy-container").status).toBe("pass");

    const stoppedDocker = new FakeDockerClient();
    stoppedDocker.containers.set(PROXY_CONTAINER_NAME, {
      id: "1",
      name: PROXY_CONTAINER_NAME,
      labels: { "wanfw.managed": "true" },
      networks: [],
      state: "exited",
    });
    const stoppedChecks = await runDoctorChecks({ store, docker: stoppedDocker });
    expect(find(stoppedChecks, "proxy-container").status).toBe("fail");
  });

  it("macvlan-probe: skipped entirely for a bridge provider", async () => {
    const store = await freshStore();
    store.setFrameworkDoc(bridgeFramework);
    const checks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(checks, "macvlan-probe").status).toBe("skip");
    expect(checks.find((c) => c.name === "macvlan-hairpin-note")).toBeUndefined();
  });

  it("macvlan-probe: pass/fail reflect the real probeNetwork result, plus an info hairpin note", async () => {
    const store = await freshStore();
    store.setFrameworkDoc(macvlanFramework);

    const passChecks = await runDoctorChecks({
      store,
      docker: new FakeDockerClient(),
      probeNetwork: async () => ({ ok: true }),
    });
    expect(find(passChecks, "macvlan-probe").status).toBe("pass");
    expect(find(passChecks, "macvlan-hairpin-note").status).toBe("info");

    const failChecks = await runDoctorChecks({
      store,
      docker: new FakeDockerClient(),
      probeNetwork: async () => ({ ok: false, reason: "no promiscuous mode" }),
    });
    expect(find(failChecks, "macvlan-probe").status).toBe("fail");
    expect(find(failChecks, "macvlan-probe").message).toContain("no promiscuous mode");
  });

  it("macvlan-probe: fail when macvlan is bound but no parent interface is configured", async () => {
    const store = await freshStore();
    store.setFrameworkDoc({ spec: { domain: "example.tld", roles: { networkProvider: "network-macvlan" }, network: {} } });
    const checks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(checks, "macvlan-probe").status).toBe("fail");
  });

  it("wan-ip-detect: pass with a detected IP, fail when detection returns nothing", async () => {
    const store = await freshStore();
    store.setFrameworkDoc(bridgeFramework);

    const passChecks = await runDoctorChecks({ store, docker: new FakeDockerClient(), detectWanIp: async () => "203.0.113.5" });
    expect(find(passChecks, "wan-ip-detect")).toEqual({ name: "wan-ip-detect", status: "pass", message: "detected WAN IP: 203.0.113.5" });

    const failChecks = await runDoctorChecks({ store, docker: new FakeDockerClient(), detectWanIp: async () => undefined });
    expect(find(failChecks, "wan-ip-detect").status).toBe("fail");
  });

  it("dns-record-match: pass when the wildcard resolves to the WAN IP, warn on mismatch, warn on no record", async () => {
    const store = await freshStore();
    store.setFrameworkDoc(bridgeFramework);

    const matching = await runDoctorChecks({
      store,
      docker: new FakeDockerClient(),
      detectWanIp: async () => "203.0.113.5",
      resolveA: async () => ["203.0.113.5"],
    });
    expect(find(matching, "dns-record-match").status).toBe("pass");

    const mismatched = await runDoctorChecks({
      store,
      docker: new FakeDockerClient(),
      detectWanIp: async () => "203.0.113.5",
      resolveA: async () => ["198.51.100.9"],
    });
    expect(find(mismatched, "dns-record-match").status).toBe("warn");

    const noRecord = await runDoctorChecks({
      store,
      docker: new FakeDockerClient(),
      detectWanIp: async () => "203.0.113.5",
      resolveA: async () => [],
    });
    expect(find(noRecord, "dns-record-match").status).toBe("warn");
  });

  it("dns-record-match: skipped when WAN IP wasn't detected, or resolveA isn't available", async () => {
    const store = await freshStore();
    store.setFrameworkDoc(bridgeFramework);

    const noWanIp = await runDoctorChecks({ store, docker: new FakeDockerClient(), resolveA: async () => ["1.2.3.4"] });
    expect(find(noWanIp, "dns-record-match").status).toBe("skip");

    const noResolver = await runDoctorChecks({ store, docker: new FakeDockerClient(), detectWanIp: async () => "203.0.113.5" });
    expect(find(noResolver, "dns-record-match").status).toBe("skip");
  });

  it("dns-provider: skipped when no dnsProvider role is bound, informational when one is", async () => {
    const store = await freshStore();
    store.setFrameworkDoc({ spec: { domain: "example.tld", roles: { networkProvider: "network-bridge" } } });
    const noneChecks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(noneChecks, "dns-provider").status).toBe("skip");

    store.setFrameworkDoc(bridgeFramework);
    const boundChecks = await runDoctorChecks({ store, docker: new FakeDockerClient() });
    expect(find(boundChecks, "dns-provider").status).toBe("info");
    expect(find(boundChecks, "dns-provider").message).toContain("dns-namecheap");
  });

  describe("exposure (the proxy's real address vs. wanfw's allocation)", () => {
    const MACVLAN = { driver: "macvlan", parent: "eth0", gateway: "192.168.1.1", ipRange: "192.168.1.240/29" };

    async function macvlanDocker(pinIp?: string): Promise<FakeDockerClient> {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p", core: true }, MACVLAN);
      await ensureContainer(docker, PROXY_CONTAINER_NAME, { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] }, { plan: "p", core: true },
        pinIp ? { network: EXPOSURE_NETWORK_NAME, ipv4: pinIp } : undefined);
      return docker;
    }

    it("passes, naming the forward target, when the proxy is pinned at wanfw's allocation", async () => {
      const store = await freshStore();
      store.setFrameworkDoc(macvlanFramework);
      store.setIpamRange({ id: "macvlan", cidr: "192.168.1.240/29", gateway: "192.168.1.1" });
      store.adoptIp("macvlan", "shared-proxy", "192.168.1.242");
      const check = find(await runDoctorChecks({ store, docker: await macvlanDocker("192.168.1.242") }), "exposure");
      expect(check.status).toBe("pass");
      expect(check.message).toMatch(/forward WAN:443 and WAN:80 to 192\.168\.1\.242 \(pinned\)/);
    });

    it("warns when the proxy isn't at the address wanfw allocated", async () => {
      const store = await freshStore();
      store.setFrameworkDoc(macvlanFramework);
      store.setIpamRange({ id: "macvlan", cidr: "192.168.1.240/29", gateway: "192.168.1.1" });
      store.adoptIp("macvlan", "shared-proxy", "192.168.1.241");
      const check = find(await runDoctorChecks({ store, docker: await macvlanDocker() }), "exposure");
      expect(check.status).toBe("warn");
      expect(check.message).toMatch(/at 192\.168\.1\.240 but wanfw allocated 192\.168\.1\.241/);
    });

    it("fails when the exposure network has the wrong driver for the bound provider", async () => {
      const store = await freshStore();
      store.setFrameworkDoc(macvlanFramework);
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p", core: true });
      const check = find(await runDoctorChecks({ store, docker }), "exposure");
      expect(check.status).toBe("fail");
      expect(check.message).toMatch(/is a bridge network but network-macvlan needs macvlan/);
    });
  });
});

describe("doctor: reconcile freshness, services, pluginhost", () => {
  const now = new Date("2026-07-01T00:10:00Z");

  it("reconcile: pass when recent, warn when stale, fail with the real error", () => {
    expect(reconcileCheck({ phase: "live", ts: "x", version: "v", lastRunAt: "2026-07-01T00:09:30Z", runCount: 12 }, now)).toEqual({
      name: "reconcile",
      status: "pass",
      message: "last reconcile 30s ago (run #12), phase live",
    });
    expect(reconcileCheck({ phase: "live", ts: "x", version: "v", lastRunAt: "2026-07-01T00:00:00Z", runCount: 3 }, now).status).toBe("warn");
    const failed = reconcileCheck(
      { phase: "error", ts: "x", version: "v", lastRunAt: "2026-07-01T00:09:59Z", lastError: { stage: "execute", plugin: "proxy-caddy", message: "caddy validate failed" } },
      now,
    );
    expect(failed.status).toBe("fail");
    expect(failed.message).toMatch(/\[execute\/proxy-caddy\] caddy validate failed/);
    expect(reconcileCheck({ phase: "reconciling", ts: "x", version: "v" }, now).status).toBe("warn");
  });

  it("services: failing beats degraded beats waiting; all live passes", () => {
    expect(servicesCheck([{ serviceId: "a", phase: "live" }, { serviceId: "b", phase: "error", lastError: { message: "exited with code 1" } }])).toMatchObject({
      status: "fail",
      message: expect.stringMatching(/failing: b \(exited with code 1\)/),
    });
    expect(servicesCheck([{ serviceId: "k", phase: "pending-approval" }]).message).toMatch(/wanfwctl approve/);
    expect(servicesCheck([{ serviceId: "a", phase: "live" }])).toMatchObject({ status: "pass", message: "1 of 1 service(s) live" });
  });
});
