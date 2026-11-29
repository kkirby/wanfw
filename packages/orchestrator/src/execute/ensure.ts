import type { ContainerSpec, MountSpec } from "../validate/index.js";
import { containingSlash24, type CreateContainerOptions, type DockerClient, type EndpointPin, type NetworkDriverOptions, type NetworkInspection } from "./docker-client.js";
import { parseCidr } from "../ipam/cidr.js";
import { computeConfigHash, computeNetworkConfigHash, computeVolumeConfigHash } from "./confighash.js";
import { MANAGED_LABEL } from "./docker-client.js";
import type { ResolvedImage } from "../updates/pins.js";

export interface StepResult {
  step: string;
  changed: boolean;
  detail: string;
}

function baseLabels(extra: Record<string, string>): Record<string, string> {
  return { [MANAGED_LABEL]: "true", ...extra };
}

/** ensureNetwork (§7): create-if-absent, label-diffed no-op otherwise. Networks are never recreated -- name is the whole identity. */
export async function ensureNetwork(
  docker: DockerClient,
  name: string,
  labels: { service?: string; plan: string; core?: boolean },
  driverOptions?: NetworkDriverOptions,
): Promise<StepResult> {
  const existing = await docker.findManagedNetworkByName(name);
  const confighash = computeNetworkConfigHash(name);
  if (existing) {
    return { step: `ensureNetwork:${name}`, changed: false, detail: "already exists" };
  }
  await docker.createNetwork(
    name,
    baseLabels({
      "wanfw.plan": labels.plan,
      "wanfw.confighash": confighash,
      ...(labels.service ? { "wanfw.service": labels.service } : {}),
      ...(labels.core ? { "wanfw.core": "true" } : {}),
    }),
    driverOptions,
  );
  return { step: `ensureNetwork:${name}`, changed: true, detail: "created" };
}

/** ensureVolume (§7): create-if-absent. Volumes are never recreated -- data must survive config edits. */
export async function ensureVolume(
  docker: DockerClient,
  name: string,
  labels: { service: string; plan: string; removeVolumesOnDelete?: boolean },
): Promise<StepResult> {
  const existing = await docker.findManagedVolumeByName(name);
  if (existing) {
    return { step: `ensureVolume:${name}`, changed: false, detail: "already exists" };
  }
  const confighash = computeVolumeConfigHash(name);
  await docker.createVolume(
    name,
    baseLabels({
      "wanfw.service": labels.service,
      "wanfw.plan": labels.plan,
      "wanfw.confighash": confighash,
      "wanfw.removeVolumesOnDelete": labels.removeVolumesOnDelete ? "true" : "false",
    }),
  );
  return { step: `ensureVolume:${name}`, changed: true, detail: "created" };
}

function dockerMountsFromSpec(mounts: MountSpec[]): Array<{ type: "volume" | "bind"; source: string; target: string; readOnly?: boolean }> {
  return mounts.map((m) => ({ type: m.type, source: m.source, target: m.target, readOnly: m.readOnly }));
}

/**
 * ensureContainer (§7 idempotency contract): compares the live container's
 * `wanfw.confighash` label to the freshly computed hash of the full spec.
 * Same hash -> no-op. Different (or absent, i.e. never created) -> Docker
 * cannot reconfigure an existing container's image/mounts/devices/etc. in
 * place, so we remove and recreate.
 *
 * `image` (service containers): the exact image to run. The hash still
 * covers the spec's image *name*; the exact image is compared separately
 * against the container's own image id, so a container created from the
 * tag before pins existed isn't recreated as long as it already runs the
 * pinned image -- and moving the pin (an update) recreates it.
 */
export async function ensureContainer(
  docker: DockerClient,
  name: string,
  spec: ContainerSpec,
  labels: { service?: string; plan: string; core?: boolean },
  /** Core-emitted containers only (the proxy): a fixed address/MAC on one network. Part of the confighash, so changing it recreates the container. */
  pin?: EndpointPin,
  image?: ResolvedImage,
): Promise<StepResult> {
  const confighash = computeConfigHash(spec, pin);
  const existing = await docker.findManagedContainerByName(name);
  const imageMatches = !image || existing?.imageId === image.id;
  if (existing && existing.labels["wanfw.confighash"] === confighash && imageMatches) {
    // Same config, but not actually running (e.g. a prior EXECUTE crashed
    // between create and start, or the host stopped it): the confighash
    // match alone doesn't mean converged, so this still counts as a step
    // that changed something.
    if (existing.state !== "running") {
      await docker.startContainer(existing.id);
      return { step: `ensureContainer:${name}`, changed: true, detail: "started (was not running)" };
    }
    return { step: `ensureContainer:${name}`, changed: false, detail: "unchanged" };
  }

  if (existing) {
    await docker.removeContainer(existing.id);
  }

  const options: CreateContainerOptions = {
    name,
    image: image?.createRef ?? spec.image,
    cmd: spec.cmd,
    entrypoint: spec.entrypoint,
    env: spec.env,
    mounts: dockerMountsFromSpec((spec.mounts ?? []).filter((m) => m.type === "bind" || m.type === "volume")),
    devices: spec.devices,
    networkMode: spec.networkMode,
    ports: spec.ports,
    capAdd: spec.capAdd,
    privileged: spec.privileged,
    securityOpt: spec.securityOpt,
    user: spec.user,
    readOnlyRootfs: spec.readOnly,
    memory: spec.resources?.memory ? parseMemory(spec.resources.memory) : undefined,
    cpus: spec.resources?.cpus ? Number(spec.resources.cpus) : undefined,
    restartPolicy: spec.restart,
    primaryNetwork: spec.networks?.[0],
    ...(pin ? { endpointPin: pin } : {}),
    labels: baseLabels({
      ...(labels.service ? { "wanfw.service": labels.service } : {}),
      "wanfw.plan": labels.plan,
      "wanfw.confighash": confighash,
      ...(labels.core ? { "wanfw.core": "true" } : {}),
      ...(spec.labels ?? {}),
    }),
  };

  const created = await docker.createContainer(options);
  await docker.startContainer(created.id);
  const detail = !existing
    ? "created"
    : existing.labels["wanfw.confighash"] === confighash
      ? `recreated with image ${image!.id.slice(7, 19)}`
      : "recreated";
  return { step: `ensureContainer:${name}`, changed: true, detail };
}

function parseMemory(mem: string): number {
  const match = /^(\d+)([kKmMgG]?)$/.exec(mem.trim());
  if (!match) return Number(mem) || 0;
  const value = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === "g" ? 1024 ** 3 : unit === "m" ? 1024 ** 2 : unit === "k" ? 1024 : 1;
  return value * multiplier;
}

/** connect (§7): attach a container to an additional network if not already attached. */
export async function connect(docker: DockerClient, containerName: string, networkName: string): Promise<StepResult> {
  const container = await docker.findManagedContainerByName(containerName);
  if (container?.networks.includes(networkName)) {
    return { step: `connect:${containerName}->${networkName}`, changed: false, detail: "already connected" };
  }
  if (!container) {
    return { step: `connect:${containerName}->${networkName}`, changed: false, detail: "container not found (will retry next reconcile)" };
  }
  await docker.connectNetwork(container.id, networkName);
  return { step: `connect:${containerName}->${networkName}`, changed: true, detail: "connected" };
}

/** disconnect: detach a container from a network it's attached to; a no-op if it isn't. */
export async function disconnect(docker: DockerClient, containerName: string, networkName: string): Promise<StepResult> {
  const container = await docker.findManagedContainerByName(containerName);
  if (!container || !container.networks.includes(networkName)) {
    return { step: `disconnect:${containerName}->${networkName}`, changed: false, detail: "not connected" };
  }
  await docker.disconnectNetwork(container.id, networkName);
  return { step: `disconnect:${containerName}->${networkName}`, changed: true, detail: "disconnected" };
}

function sameCidr(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return a === b;
  try {
    const pa = parseCidr(a);
    const pb = parseCidr(b);
    return pa.networkInt === pb.networkInt && pa.prefixLen === pb.prefixLen;
  } catch {
    return a === b;
  }
}

/**
 * How an existing network differs from what's wanted, as human-readable
 * reasons (empty = matches). Only what the caller specified is compared:
 * a bridge network's subnet is Docker's choice, so only its driver counts.
 */
export function describeNetworkDrift(existing: NetworkInspection, desired: NetworkDriverOptions | undefined): string[] {
  const drift: string[] = [];
  const wantDriver = desired?.driver ?? "bridge";
  if (existing.driver !== wantDriver) drift.push(`driver is ${existing.driver}, want ${wantDriver}`);
  if (desired?.parent && existing.parent !== desired.parent) drift.push(`parent is ${existing.parent ?? "(none)"}, want ${desired.parent}`);
  if (desired?.gateway) {
    const wantSubnet = desired.subnet ?? containingSlash24(desired.gateway);
    if (!sameCidr(existing.subnet, wantSubnet)) drift.push(`subnet is ${existing.subnet ?? "(none)"}, want ${wantSubnet}`);
    if (existing.gateway !== desired.gateway) drift.push(`gateway is ${existing.gateway ?? "(none)"}, want ${desired.gateway}`);
    if (desired.ipRange && !sameCidr(existing.ipRange, desired.ipRange)) drift.push(`ip range is ${existing.ipRange ?? "(none)"}, want ${desired.ipRange}`);
  }
  return drift;
}

/**
 * The exposure network, kept matching the bound provider's plan. Unlike
 * every other network (`ensureNetwork`: name is the whole identity, never
 * recreated), this one IS recreated when its driver/parent/IPAM drift --
 * e.g. a `wanfw_exposure` created before the macvlan driver was actually
 * honored is a plain bridge network forever otherwise, or the operator
 * switched providers. The only container ever attached to it is the
 * proxy (`proxyContainerName`), which is removed first and recreated by
 * the caller's next `ensureContainer`; anything else attached is
 * refused rather than disturbed.
 */
export async function ensureExposureNetwork(
  docker: DockerClient,
  name: string,
  labels: { plan: string },
  desired: NetworkDriverOptions | undefined,
  proxyContainerName: string,
): Promise<StepResult> {
  const existing = await docker.inspectNetwork(name);
  if (!existing) return ensureNetwork(docker, name, { plan: labels.plan, core: true }, desired);

  const drift = describeNetworkDrift(existing, desired);
  if (drift.length === 0) return { step: `ensureNetwork:${name}`, changed: false, detail: "already exists" };

  const strangers = existing.containers.filter((c) => c !== proxyContainerName);
  if (strangers.length > 0) {
    throw new Error(
      `${name} doesn't match the network provider's plan (${drift.join("; ")}), but it can't be recreated while other containers are attached to it: ${strangers.join(", ")}`,
    );
  }
  const proxy = await docker.findManagedContainerByName(proxyContainerName);
  if (proxy) await docker.removeContainer(proxy.id);
  await docker.removeNetwork(existing.id);
  await ensureNetwork(docker, name, { plan: labels.plan, core: true }, desired);
  return { step: `ensureNetwork:${name}`, changed: true, detail: `recreated: ${drift.join("; ")}` };
}
