import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../state-store/store.js";
import { SigningKeyManager } from "../signing-key.js";
import { AuditLog } from "../audit-log.js";
import { FakeDockerClient } from "./fake-docker-client.js";
import { ensureContainer, ensureExposureNetwork, ensureNetwork, describeNetworkDrift } from "./ensure.js";
import { adoptRunningProxyAddress, applyPinnedProxyIp, observeExposure } from "./exposure.js";
import { EXPOSURE_NETWORK_NAME, PROXY_CONTAINER_NAME, resolveProxyPin, type NetworkPlanLike } from "./proxy-container.js";
import { buildExecuteStage } from "../reconciler/execute-stage.js";
import { dockerAllocatableAddresses, macForIp } from "../ipam/cidr.js";
import type { DesiredState, LoadedDocument } from "../desired-state/index.js";
import type { JsonValue } from "@wanfw/core-schemas";
import type { PlanGraph } from "../reconciler/plan-stage.js";
import type { ReconcileRunContext } from "../reconciler/types.js";

const MACVLAN = { driver: "macvlan", parent: "eth0", gateway: "192.168.1.1", ipRange: "192.168.1.240/29" };

function macvlanPlan(ip: string): NetworkPlanLike {
  return {
    resources: [{ name: EXPOSURE_NETWORK_NAME, driver: "macvlan", parent: "eth0", ipamSubnet: "192.168.1.240/29", ipamGateway: "192.168.1.1" }],
    attachment: { network: EXPOSURE_NETWORK_NAME, ip },
    endpoint: { kind: "dedicated-ip" },
  };
}

function frameworkDoc(network?: Record<string, JsonValue>): LoadedDocument {
  return {
    kind: "Framework",
    id: "framework",
    spec: {
      domain: "example.tld",
      deploymentMode: "subdomain",
      acmeEmail: "ops@example.tld",
      roles: { networkProvider: "network-macvlan" },
      ...(network ? { network } : {}),
    },
    schemaVersion: 1,
    sourcePath: "framework.json",
  };
}

describe("macvlan exposure: the proxy's real, stable, visible address", () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(() => {
    stores.splice(0).forEach((s) => s.close());
    dirs.splice(0).forEach((d) => rm(d, { recursive: true, force: true }).catch(() => {}));
  });

  async function tempDir(): Promise<string> {
    const d = await mkdtemp(join(tmpdir(), "wanfw-exposure-"));
    dirs.push(d);
    return d;
  }

  async function makeStore(): Promise<StateStore> {
    const store = new StateStore(join(await tempDir(), "state.sqlite3"));
    stores.push(store);
    store.setIpamRange({ id: "macvlan", cidr: "192.168.1.240/29", gateway: "192.168.1.1" });
    return store;
  }

  async function makeAuditLog(): Promise<AuditLog> {
    const dir = await tempDir();
    const key = await SigningKeyManager.loadOrCreate(join(dir, "signing.key"));
    return new AuditLog(join(dir, "audit.jsonl"), () => key);
  }

  it("Docker's own pick inside an IPRange includes the slice's first address -- the root cause of wanfw reporting .241 while the proxy sat at .240", () => {
    expect(dockerAllocatableAddresses("192.168.1.0/24", "192.168.1.1", "192.168.1.240/29")[0]).toBe("192.168.1.240");
  });

  describe("pinning", () => {
    it("creates the proxy at exactly the pinned address and MAC, and a re-run with the same pin is a no-op", async () => {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p", core: true }, MACVLAN);
      const pin = { network: EXPOSURE_NETWORK_NAME, ipv4: "192.168.1.243", mac: macForIp("192.168.1.243") };
      const spec = { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] };

      expect((await ensureContainer(docker, PROXY_CONTAINER_NAME, spec, { plan: "p", core: true }, pin)).changed).toBe(true);
      const inspected = await docker.inspectContainer(PROXY_CONTAINER_NAME);
      expect(inspected?.networks[EXPOSURE_NETWORK_NAME]).toEqual({ ipv4: "192.168.1.243", pinnedIpv4: "192.168.1.243", mac: "02:42:c0:a8:01:f3" });

      expect((await ensureContainer(docker, PROXY_CONTAINER_NAME, spec, { plan: "p2", core: true }, pin)).changed).toBe(false);
    });

    it("a changed pin recreates the container at the new address", async () => {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p", core: true }, MACVLAN);
      const spec = { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] };
      await ensureContainer(docker, PROXY_CONTAINER_NAME, spec, { plan: "p" }, { network: EXPOSURE_NETWORK_NAME, ipv4: "192.168.1.243" });
      const second = await ensureContainer(docker, PROXY_CONTAINER_NAME, spec, { plan: "p" }, { network: EXPOSURE_NETWORK_NAME, ipv4: "192.168.1.244" });
      expect(second.detail).toBe("recreated");
      expect((await docker.inspectContainer(PROXY_CONTAINER_NAME))?.networks[EXPOSURE_NETWORK_NAME]?.ipv4).toBe("192.168.1.244");
    });

    it("an unpinned container's confighash is unchanged by the pin feature (service containers are not recreated on upgrade)", async () => {
      const { computeConfigHash } = await import("./confighash.js");
      const spec = { image: "jellyfin/jellyfin:10.9.11" };
      expect(computeConfigHash(spec)).toBe(computeConfigHash(spec, undefined));
      expect(computeConfigHash(spec)).not.toBe(computeConfigHash(spec, { network: "n", ipv4: "1.2.3.4" }));
    });
  });

  describe("resolveProxyPin -- core decides whether to honor the provider's proposed address", () => {
    it("pins to the address wanfw itself allocated, with a stable IP-derived MAC", async () => {
      const store = await makeStore();
      const ip = store.allocateIp("macvlan", "shared-proxy");
      expect(resolveProxyPin(store, macvlanPlan(ip), EXPOSURE_NETWORK_NAME, MACVLAN)).toEqual({
        network: EXPOSURE_NETWORK_NAME,
        ipv4: ip,
        mac: macForIp(ip),
      });
    });

    it("refuses an address wanfw didn't allocate (a plugin must not choose where the proxy lives)", async () => {
      const store = await makeStore();
      store.allocateIp("macvlan", "shared-proxy");
      expect(() => resolveProxyPin(store, macvlanPlan("192.168.1.1"), EXPOSURE_NETWORK_NAME, MACVLAN)).toThrow(/didn't allocate/);
    });

    it("refuses an allocation outside the subnet or on the gateway", async () => {
      const store = await makeStore();
      store.adoptIp("macvlan", "shared-proxy", "10.9.9.9");
      expect(() => resolveProxyPin(store, macvlanPlan("10.9.9.9"), EXPOSURE_NETWORK_NAME, MACVLAN)).toThrow(/outside/);
      store.adoptIp("macvlan", "shared-proxy", "192.168.1.1");
      expect(() => resolveProxyPin(store, macvlanPlan("192.168.1.1"), EXPOSURE_NETWORK_NAME, MACVLAN)).toThrow(/gateway/);
    });

    it("returns nothing for a provider that plans no address (bridge)", async () => {
      const store = await makeStore();
      expect(resolveProxyPin(store, { attachment: { network: EXPOSURE_NETWORK_NAME } }, EXPOSURE_NETWORK_NAME, undefined)).toBeUndefined();
    });
  });

  describe("exposure network drift", () => {
    it("recreates a bridge-driver wanfw_exposure (created before the macvlan driver was honored) as macvlan, removing the proxy first", async () => {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "old", core: true });
      await ensureContainer(docker, PROXY_CONTAINER_NAME, { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] }, { plan: "old", core: true });

      const result = await ensureExposureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p" }, MACVLAN, PROXY_CONTAINER_NAME);
      expect(result.changed).toBe(true);
      expect(result.detail).toMatch(/driver is bridge, want macvlan/);
      expect((await docker.inspectNetwork(EXPOSURE_NETWORK_NAME))?.driver).toBe("macvlan");
      expect(docker.containers.has(PROXY_CONTAINER_NAME)).toBe(false); // recreated by the caller's next ensureContainer
    });

    it("refuses to recreate it while a container other than the proxy is attached", async () => {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "old", core: true });
      await ensureContainer(docker, "someone-else", { image: "x", networks: [EXPOSURE_NETWORK_NAME] }, { plan: "old" });
      await expect(ensureExposureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p" }, MACVLAN, PROXY_CONTAINER_NAME)).rejects.toThrow(/someone-else/);
    });

    it("leaves a matching network alone, and only compares what was asked for", async () => {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p", core: true }, MACVLAN);
      expect((await ensureExposureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p" }, MACVLAN, PROXY_CONTAINER_NAME)).changed).toBe(false);
      expect(describeNetworkDrift({ id: "x", name: "n", driver: "bridge", subnet: "172.18.0.0/16", containers: [] }, { driver: "bridge" })).toEqual([]);
    });
  });

  describe("adoption -- keeping a pre-pinning proxy exactly where the router already forwards", () => {
    async function legacyProxy(docker: FakeDockerClient): Promise<string> {
      // What pre-pinning wanfw did: create the proxy with no address, so Docker picks the first free one in the IPRange.
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "old", core: true }, MACVLAN);
      await ensureContainer(docker, PROXY_CONTAINER_NAME, { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] }, { plan: "old", core: true });
      return (await docker.inspectContainer(PROXY_CONTAINER_NAME))!.networks[EXPOSURE_NETWORK_NAME]!.ipv4!;
    }

    it("adopts the running proxy's Docker-chosen address and MAC over wanfw's stale allocation, and audits it", async () => {
      const store = await makeStore();
      const auditLog = await makeAuditLog();
      const docker = new FakeDockerClient();
      expect(store.allocateIp("macvlan", "shared-proxy")).toBe("192.168.1.241"); // what wanfw believed
      const actual = await legacyProxy(docker);
      expect(actual).toBe("192.168.1.240"); // what Docker actually did

      const adopted = await adoptRunningProxyAddress({ store, docker, auditLog });
      expect(adopted).toEqual({ from: "192.168.1.241", to: "192.168.1.240", mac: macForIp("192.168.1.240") });
      expect(store.allocateIp("macvlan", "shared-proxy")).toBe("192.168.1.240");
      expect(auditLog.readAll().map((e) => e.type)).toContain("exposure.ip.adopted");

      // second boot: nothing to do
      expect(await adoptRunningProxyAddress({ store, docker, auditLog })).toBeUndefined();
    });

    it("does nothing for an already-pinned proxy, a stopped one, a non-macvlan deployment, or when the operator pinned proxyIp", async () => {
      const auditLog = await makeAuditLog();

      const noRange = new StateStore(join(await tempDir(), "s.sqlite3"));
      stores.push(noRange);
      const docker1 = new FakeDockerClient();
      await legacyProxy(docker1);
      expect(await adoptRunningProxyAddress({ store: noRange, docker: docker1, auditLog })).toBeUndefined();

      const store = await makeStore();
      const docker2 = new FakeDockerClient();
      await legacyProxy(docker2);
      docker2.setContainerState(PROXY_CONTAINER_NAME, "exited", { exitCode: 1 });
      expect(await adoptRunningProxyAddress({ store, docker: docker2, auditLog })).toBeUndefined();

      const docker3 = new FakeDockerClient();
      await ensureNetwork(docker3, EXPOSURE_NETWORK_NAME, { plan: "p", core: true }, MACVLAN);
      await ensureContainer(docker3, PROXY_CONTAINER_NAME, { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] }, { plan: "p" }, {
        network: EXPOSURE_NETWORK_NAME,
        ipv4: "192.168.1.244",
      });
      expect(await adoptRunningProxyAddress({ store, docker: docker3, auditLog })).toBeUndefined();

      store.setFrameworkDoc({ spec: { network: { macvlan: { proxyIp: "192.168.1.245" } } } } as never);
      const docker4 = new FakeDockerClient();
      await legacyProxy(docker4);
      expect(await adoptRunningProxyAddress({ store, docker: docker4, auditLog })).toBeUndefined();
    });

    it("end to end: adoption at boot, then EXECUTE pins the proxy at the address it already had -- same IP, same MAC", async () => {
      const store = await makeStore();
      const auditLog = await makeAuditLog();
      const docker = new FakeDockerClient();
      store.allocateIp("macvlan", "shared-proxy"); // stale .241
      const before = await legacyProxy(docker);
      const beforeMac = (await docker.inspectContainer(PROXY_CONTAINER_NAME))!.networks[EXPOSURE_NETWORK_NAME]!.mac;

      await adoptRunningProxyAddress({ store, docker, auditLog });
      const planned = store.allocateIp("macvlan", "shared-proxy"); // what network-macvlan's plan will now carry

      const proxycfgDir = await tempDir();
      const stage = buildExecuteStage({ store, docker, proxycfgDir, certsVolumeName: "c", proxycfgVolumeName: "p" });
      const desiredState: DesiredState = {
        framework: frameworkDoc({ macvlan: { parent: "eth0", reservedCidr: "192.168.1.240/29", gateway: "192.168.1.1" } }),
        services: new Map(),
        pluginConfigs: new Map(),
        errors: [],
      };
      const planGraph: PlanGraph = { servicePlans: {}, routes: [], certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] }, routeCerts: [], networkPlan: macvlanPlan(planned) };
      const result = await stage.run({ desiredState, planGraph } as unknown as ReconcileRunContext);
      expect(result).toEqual({ ok: true });

      const after = (await docker.inspectContainer(PROXY_CONTAINER_NAME))!.networks[EXPOSURE_NETWORK_NAME]!;
      expect(after).toEqual({ ipv4: before, pinnedIpv4: before, mac: beforeMac });
    });
  });

  describe("applyPinnedProxyIp (framework.spec.network.macvlan.proxyIp)", () => {
    it("makes the operator's address the proxy's allocation", async () => {
      const store = await makeStore();
      store.allocateIp("macvlan", "shared-proxy");
      expect(applyPinnedProxyIp(store, { spec: { network: { macvlan: { proxyIp: "192.168.1.246" } } } })).toBe(true);
      expect(store.allocateIp("macvlan", "shared-proxy")).toBe("192.168.1.246");
      expect(applyPinnedProxyIp(store, { spec: { network: { macvlan: { proxyIp: "192.168.1.246" } } } })).toBe(false);
    });
  });

  describe("observeExposure -- what to forward the router to, straight from Docker", () => {
    it("macvlan: forward instructions name the proxy's actual address", async () => {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p", core: true }, MACVLAN);
      await ensureContainer(docker, PROXY_CONTAINER_NAME, { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] }, { plan: "p" }, {
        network: EXPOSURE_NETWORK_NAME,
        ipv4: "192.168.1.242",
      });
      await docker.startContainer((await docker.findManagedContainerByName(PROXY_CONTAINER_NAME))!.id);

      const status = await observeExposure({ docker, networkPlan: macvlanPlan("192.168.1.242"), providerId: "network-macvlan" });
      expect(status).toMatchObject({
        provider: "network-macvlan",
        driver: "macvlan",
        plannedIp: "192.168.1.242",
        actualIp: "192.168.1.242",
        pinned: true,
        proxyState: "running",
        forwardInstructions: ["WAN:443 -> 192.168.1.242:443", "WAN:80 -> 192.168.1.242:80"],
        problems: [],
      });
    });

    it("flags a proxy that isn't where wanfw planned it", async () => {
      const docker = new FakeDockerClient();
      await ensureNetwork(docker, EXPOSURE_NETWORK_NAME, { plan: "p", core: true }, MACVLAN);
      await ensureContainer(docker, PROXY_CONTAINER_NAME, { image: "caddy", networks: [EXPOSURE_NETWORK_NAME] }, { plan: "p" });
      await docker.startContainer((await docker.findManagedContainerByName(PROXY_CONTAINER_NAME))!.id);
      const status = await observeExposure({ docker, networkPlan: macvlanPlan("192.168.1.241"), providerId: "network-macvlan" });
      expect(status.actualIp).toBe("192.168.1.240");
      expect(status.problems.join(" ")).toMatch(/at 192\.168\.1\.240, but wanfw planned 192\.168\.1\.241/);
    });

    it("bridge: forward instructions use the host's LAN IP when the installer provided it", async () => {
      const docker = new FakeDockerClient();
      const networkPlan: NetworkPlanLike = {
        resources: [{ name: EXPOSURE_NETWORK_NAME, driver: "bridge" }],
        attachment: { network: EXPOSURE_NETWORK_NAME },
        endpoint: { kind: "host-ports", ports: [{ hostPort: 443 }, { hostPort: 80 }] },
      };
      const status = await observeExposure({ docker, networkPlan, providerId: "network-bridge", hostLanIp: "192.168.1.10" });
      expect(status.forwardInstructions).toEqual(["WAN:443 -> 192.168.1.10:443", "WAN:80 -> 192.168.1.10:80"]);
      expect(status.problems).toContain("the proxy container doesn't exist yet");
    });
  });
});
