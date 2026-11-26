import { atomicWriteFile } from "@wanfw/core-schemas";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type { StateStore } from "../state-store/store.js";
import type { AuditLog } from "../audit-log.js";
import { containingSlash24, type DockerClient } from "./docker-client.js";
import { isIpInCidr } from "../ipam/cidr.js";
import {
  EXPOSURE_NETWORK_NAME,
  PROXY_CONTAINER_NAME,
  PROXY_IPAM_OWNER,
  PROXY_IPAM_RANGE,
  type NetworkPlanLike,
} from "./proxy-container.js";

interface MacvlanConfig {
  subnet?: string;
  gateway?: string;
  reservedCidr?: string;
  proxyIp?: string;
}

function macvlanConfigOf(frameworkDoc: unknown): MacvlanConfig | undefined {
  return (frameworkDoc as { spec?: { network?: { macvlan?: MacvlanConfig } } } | undefined)?.spec?.network?.macvlan;
}

export interface AdoptionResult {
  from: string | null;
  to: string;
  mac?: string;
}

/**
 * Boot-time, before the first reconcile: if a proxy is already running on
 * the macvlan exposure network at an address Docker chose (no pinned
 * IPAMConfig -- every proxy created before pinning existed), record THAT
 * address as the shared proxy's allocation, MAC included. The next
 * reconcile then pins the proxy to the address it already has, so the
 * operator's router port-forward keeps working -- instead of "fixing" the
 * mismatch by moving the proxy to the address wanfw had (wrongly) believed
 * it had all along.
 *
 * Skipped when: not a macvlan deployment (no range), no running proxy, the
 * proxy is already pinned, its address is outside the LAN subnet or is the
 * gateway, or the operator pinned an explicit `macvlan.proxyIp` (which LOAD
 * applies instead).
 */
export async function adoptRunningProxyAddress(deps: {
  store: StateStore;
  docker: DockerClient;
  auditLog: AuditLog;
}): Promise<AdoptionResult | undefined> {
  const range = deps.store.getIpamRange(PROXY_IPAM_RANGE);
  if (!range) return undefined;
  const macvlan = macvlanConfigOf(deps.store.getFrameworkDoc());
  if (macvlan?.proxyIp) return undefined;

  const proxy = await deps.docker.inspectContainer(PROXY_CONTAINER_NAME);
  if (!proxy || proxy.state !== "running") return undefined;
  const attachment = proxy.networks[EXPOSURE_NETWORK_NAME];
  if (!attachment?.ipv4 || attachment.pinnedIpv4) return undefined;

  const subnet = macvlan?.subnet ?? containingSlash24(range.gateway);
  if (!isIpInCidr(attachment.ipv4, subnet) || attachment.ipv4 === range.gateway) return undefined;

  const current = deps.store.getOwnerAllocation(PROXY_IPAM_RANGE, PROXY_IPAM_OWNER);
  if (current?.ip === attachment.ipv4 && (current.mac ?? undefined) === attachment.mac) return undefined;

  deps.store.adoptIp(PROXY_IPAM_RANGE, PROXY_IPAM_OWNER, attachment.ipv4, attachment.mac);
  const result: AdoptionResult = { from: current?.ip ?? null, to: attachment.ipv4, ...(attachment.mac ? { mac: attachment.mac } : {}) };
  deps.auditLog.append({ type: "exposure.ip.adopted", details: { ...result } });
  return result;
}

/**
 * The operator's explicit `framework.spec.network.macvlan.proxyIp`, applied
 * as the shared proxy's allocation (LOAD calls this after syncing the IPAM
 * range). Returns true when it changed anything.
 */
export function applyPinnedProxyIp(store: StateStore, frameworkDoc: unknown): boolean {
  const proxyIp = macvlanConfigOf(frameworkDoc)?.proxyIp;
  if (!proxyIp || !store.getIpamRange(PROXY_IPAM_RANGE)) return false;
  if (store.getOwnerAllocation(PROXY_IPAM_RANGE, PROXY_IPAM_OWNER)?.ip === proxyIp) return false;
  store.adoptIp(PROXY_IPAM_RANGE, PROXY_IPAM_OWNER, proxyIp);
  return true;
}

/** `wanfw_status/exposure.json`: where the proxy is actually reachable, as Docker reports it -- what the operator forwards their router to. */
export interface ExposureStatus {
  provider: string | null;
  /** The exposure network's driver as it actually exists (null if it doesn't). */
  driver: string | null;
  parent?: string;
  subnet?: string;
  ipRange?: string;
  gateway?: string;
  /** The address the network provider planned for the proxy (macvlan), if any. */
  plannedIp?: string;
  /** The address the proxy container actually has on the exposure network. */
  actualIp?: string;
  /** True when Docker was told to use exactly `plannedIp` (it can't drift). */
  pinned: boolean;
  mac?: string;
  /** Host ports the proxy publishes (bridge). */
  hostPorts: number[];
  proxyState: string | null;
  /** One line per port to forward on the router -- the thing operators actually need. */
  forwardInstructions: string[];
  /** Anything that means the proxy isn't reachable where it should be. */
  problems: string[];
  observedAt: string;
}

export async function observeExposure(deps: {
  docker: DockerClient;
  networkPlan: NetworkPlanLike | undefined;
  providerId: string | undefined;
  /** This host's LAN IP, when the installer supplied it (WANFW_HOST_LAN_IP) -- the orchestrator has no network of its own to find it with. */
  hostLanIp?: string;
}): Promise<ExposureStatus> {
  const networkName = deps.networkPlan?.attachment?.network ?? EXPOSURE_NETWORK_NAME;
  const [proxy, network] = await Promise.all([deps.docker.inspectContainer(PROXY_CONTAINER_NAME), deps.docker.inspectNetwork(networkName)]);
  const attachment = proxy?.networks[networkName];
  const plannedIp = deps.networkPlan?.attachment?.ip;
  const hostPorts =
    deps.networkPlan?.endpoint?.kind === "host-ports" ? (deps.networkPlan.endpoint.ports ?? []).map((p) => p.hostPort) : [];

  const problems: string[] = [];
  if (!network) problems.push(`the exposure network ${networkName} doesn't exist yet`);
  if (!proxy) problems.push("the proxy container doesn't exist yet");
  else if (proxy.state !== "running") problems.push(`the proxy container is ${proxy.state}${proxy.exitCode !== undefined ? ` (exit code ${proxy.exitCode})` : ""}`);
  else if (!attachment) problems.push(`the proxy isn't attached to ${networkName}`);
  if (plannedIp && attachment?.ipv4 && attachment.ipv4 !== plannedIp) {
    problems.push(`the proxy is at ${attachment.ipv4}, but wanfw planned ${plannedIp} -- it will be re-pinned on the next reconcile`);
  }
  const wantDriver = deps.networkPlan?.resources?.find((r) => r.name === networkName)?.driver;
  if (wantDriver && network && network.driver !== wantDriver) {
    problems.push(`${networkName} is a ${network.driver} network, but the provider wants ${wantDriver}`);
  }

  const forwardInstructions: string[] = [];
  if (network?.driver === "macvlan" && attachment?.ipv4) {
    forwardInstructions.push(`WAN:443 -> ${attachment.ipv4}:443`, `WAN:80 -> ${attachment.ipv4}:80`);
  } else if (hostPorts.length > 0) {
    const target = deps.hostLanIp ?? "<this host's LAN IP>";
    for (const port of hostPorts) forwardInstructions.push(`WAN:${port} -> ${target}:${port}`);
  }

  return {
    provider: deps.providerId ?? null,
    driver: network?.driver ?? null,
    ...(network?.parent ? { parent: network.parent } : {}),
    ...(network?.subnet ? { subnet: network.subnet } : {}),
    ...(network?.ipRange ? { ipRange: network.ipRange } : {}),
    ...(network?.gateway ? { gateway: network.gateway } : {}),
    ...(plannedIp ? { plannedIp } : {}),
    ...(attachment?.ipv4 ? { actualIp: attachment.ipv4 } : {}),
    pinned: Boolean(attachment?.pinnedIpv4),
    ...(attachment?.mac ? { mac: attachment.mac } : {}),
    hostPorts,
    proxyState: proxy?.state ?? null,
    forwardInstructions,
    problems,
    observedAt: new Date().toISOString(),
  };
}

export function exposureStatusPath(statusDir: string): string {
  return join(statusDir, "exposure.json");
}

export async function writeExposureStatus(statusDir: string, status: ExposureStatus): Promise<void> {
  await atomicWriteFile(exposureStatusPath(statusDir), JSON.stringify(status, null, 2), { mode: 0o644 });
}

export async function readExposureStatus(statusDir: string): Promise<ExposureStatus | null> {
  try {
    return JSON.parse(await readFile(exposureStatusPath(statusDir), "utf8")) as ExposureStatus;
  } catch {
    return null;
  }
}
