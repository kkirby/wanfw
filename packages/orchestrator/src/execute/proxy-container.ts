import type { ContainerSpec } from "../validate/index.js";
import type { StateStore } from "../state-store/store.js";
import { containingSlash24, type EndpointPin } from "./docker-client.js";
import { isIpInCidr, macForIp } from "../ipam/cidr.js";

export const PROXY_CONTAINER_NAME = "wanfw-proxy";
/** The shared exposure network every v1 network provider attaches the proxy to. */
export const EXPOSURE_NETWORK_NAME = "wanfw_exposure";
/** IPAM identity of the shared proxy's macvlan address (network-macvlan passes `EndpointRequest.purpose` as the owner). */
export const PROXY_IPAM_RANGE = "macvlan";
export const PROXY_IPAM_OWNER = "shared-proxy";
// T6.3: pinned by digest; re-resolve `docker pull caddy:2 && docker inspect --format='{{index .RepoDigests 0}}' caddy:2` and bump when intentionally upgrading Caddy.
const PROXY_IMAGE = "caddy@sha256:af5fdcd76f2db5e4e974ee92f96ee8c0fc3edb55bd4ba5032547cbf3f65e486d";

export interface NetworkPlanLike {
  /** `ip`: the provider's fixed address for the proxy on the exposure network (macvlan). Was dropped here entirely, so Docker picked its own. */
  attachment?: { network?: string; ip?: string };
  endpoint?: { kind?: string; ports?: Array<{ hostPort: number }> };
  /** T5.2/T5.5 real-hardware fix: the provider's own declared network resources (driver, parent interface, IPAM subnet/gateway for macvlan) -- previously present in the plan but never actually read by EXECUTE, so the exposure network always came up as an ordinary bridge network regardless of the bound provider. */
  resources?: Array<{ name: string; driver?: string; parent?: string; ipamSubnet?: string; ipamGateway?: string }>;
}

/**
 * Core-emitted proxy ContainerSpec (§8.4, ADR-9): `caddy:2.x`, read-only
 * mounts of the compose-managed `wanfw_certs`/`wanfw_proxycfg` volumes --
 * core authority only *attaches* to them, it doesn't create/own them --
 * dual-homed onto the exposure network plus every `wanfw_svc_<id>` network
 * so health checks and reload never depend on the WAN-facing path (§8.4).
 * This spec is emitted by the orchestrator itself, not a plugin -- it goes
 * through `validateCoreEmittedSpec` (T3.6) for classification/audit, never
 * plugin grant checks, and is never written to the compose file.
 *
 * `certsVolumeName`/`proxycfgVolumeName` are passed in rather than
 * hardcoded (T4.7 fix, found by live verification): Docker Compose always
 * names a project's volumes `<project>_<key>` -- `docker-compose.yml`
 * declares `name: wanfw` plus volume keys `wanfw_certs`/`wanfw_proxycfg`,
 * so the *actual* volumes that exist are `wanfw_wanfw_certs`/
 * `wanfw_wanfw_proxycfg`, not the bare literal this function used to
 * mount by. That mismatch didn't error -- the Docker API silently
 * auto-creates a new, empty, never-written-to volume under an unrecognized
 * name instead of failing -- so the proxy container ran for multiple
 * milestones' worth of live verification quietly serving Caddy's own
 * built-in sample config from a phantom volume, never the framework's
 * real one. `main.ts` passes the real names computed once, in one place.
 */
export function buildProxyContainerSpec(
  exposureNetwork: string,
  serviceNetworks: string[],
  hostPorts: number[],
  certsVolumeName: string,
  proxycfgVolumeName: string,
): ContainerSpec {
  return {
    image: PROXY_IMAGE,
    mounts: [
      { type: "volume", source: certsVolumeName, target: "/data/certs", readOnly: true },
      { type: "volume", source: proxycfgVolumeName, target: "/etc/caddy", readOnly: true },
    ],
    ports: hostPorts,
    networks: [exposureNetwork, ...serviceNetworks],
    restart: "unless-stopped",
  };
}

/**
 * The exposure network's driver options from the plan's `resources` entry
 * (undefined for a provider that declares none, which lets Docker default
 * to `bridge`). For macvlan: the plan's `ipamSubnet` is wanfw's reserved
 * slice, applied as the Docker network's IPRange; the network's full
 * Subnet is the real LAN (`lanSubnet`, framework.spec.network.macvlan.subnet,
 * computed here in core rather than in the plugin), falling back to the
 * /24 containing the gateway for framework docs that predate it.
 */
export function exposureNetworkDriverOptions(
  networkPlan: NetworkPlanLike | undefined,
  exposureNetwork: string | undefined,
  lanSubnet?: string,
): { driver?: string; parent?: string; subnet?: string; ipRange?: string; gateway?: string } | undefined {
  if (!exposureNetwork) return undefined;
  const resource = networkPlan?.resources?.find((r) => r.name === exposureNetwork);
  if (!resource) return undefined;
  return {
    driver: resource.driver,
    parent: resource.parent,
    ...(resource.ipamGateway ? { gateway: resource.ipamGateway } : {}),
    ...(resource.ipamSubnet ? { ipRange: resource.ipamSubnet } : {}),
    ...(resource.ipamGateway && lanSubnet ? { subnet: lanSubnet } : {}),
  };
}

export function proxyNetworksFrom(networkPlan: NetworkPlanLike | undefined, serviceIds: string[]): {
  exposureNetwork: string | undefined;
  serviceNetworks: string[];
  hostPorts: number[];
} {
  const exposureNetwork = networkPlan?.attachment?.network;
  const hostPorts = networkPlan?.endpoint?.kind === "host-ports" ? (networkPlan.endpoint.ports ?? []).map((p) => p.hostPort) : [];
  const serviceNetworks = serviceIds.map((id) => `wanfw_svc_${id}`);
  return { exposureNetwork, serviceNetworks, hostPorts };
}

/**
 * The fixed address (and MAC) to pin the proxy to on the exposure network,
 * or undefined when the provider doesn't ask for one (bridge). The IP comes
 * from the network provider's plan, but core decides whether to honor it:
 * it must be exactly the address wanfw's own IPAM holds for the shared
 * proxy (a plugin must not be able to park the proxy on, say, the
 * router's address) and must sit inside the network's subnet. The MAC is
 * the one recorded with the allocation (an adopted container's real MAC),
 * else one derived from the IP -- either way stable across recreation.
 */
export function resolveProxyPin(
  store: StateStore,
  networkPlan: NetworkPlanLike | undefined,
  exposureNetwork: string | undefined,
  driverOptions: { subnet?: string; gateway?: string } | undefined,
): EndpointPin | undefined {
  const ip = networkPlan?.attachment?.ip;
  if (!ip || !exposureNetwork) return undefined;
  const allocation = store.getOwnerAllocation(PROXY_IPAM_RANGE, PROXY_IPAM_OWNER);
  if (!allocation || allocation.ip !== ip) {
    throw new Error(
      `the network provider proposed ${ip} for the proxy, but wanfw's own allocation for it is ${allocation?.ip ?? "(none)"} -- refusing to pin an address wanfw didn't allocate`,
    );
  }
  const subnet = driverOptions?.subnet ?? (driverOptions?.gateway ? containingSlash24(driverOptions.gateway) : undefined);
  if (subnet && !isIpInCidr(ip, subnet)) {
    throw new Error(`the proxy address ${ip} is outside the exposure network's subnet ${subnet}`);
  }
  if (driverOptions?.gateway === ip) {
    throw new Error(`the proxy address ${ip} is the LAN gateway's address`);
  }
  return { network: exposureNetwork, ipv4: ip, mac: allocation.mac ?? macForIp(ip) };
}
