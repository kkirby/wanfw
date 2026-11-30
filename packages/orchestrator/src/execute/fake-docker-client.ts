import { createHash } from "node:crypto";
import { dockerAllocatableAddresses, macForIp } from "../ipam/cidr.js";
import type {
  ContainerInspection,
  ContainerNetworkAttachment,
  ContainerStats,
  CreateContainerOptions,
  DockerClient,
  DockerContainerInfo,
  DockerNetworkInfo,
  DockerVolumeInfo,
  ImageInfo,
  NetworkDriverOptions,
  NetworkInspection,
} from "./docker-client.js";

interface FakeContainerDetail {
  image: string;
  imageId?: string;
  exitCode?: number;
  restartCount: number;
  health?: string;
  attachments: Map<string, ContainerNetworkAttachment>;
}

/**
 * In-memory fake for unit-testing without a live Docker daemon. It models
 * the Docker behaviors real bugs have hidden behind, rather than accepting
 * anything:
 * - the primary network (HostConfig.NetworkMode) is attached at create;
 *   creating against, or connecting to, a network that doesn't exist fails
 *   ("network X not found");
 * - every attachment gets an address from that network's range the way
 *   Docker's IPAM picks one (or the pinned one, if requested), and a MAC;
 * - removing a network that still has containers attached fails;
 * - images live in a local store keyed by id, found by tag, `repo@digest`
 *   or id; a pull fetches what the simulated registry serves for that tag
 *   and moves the tag (the old image keeps its id but loses the name);
 *   images in use can't be removed.
 *
 * `imageStore = "containerd"` models Docker's containerd image store: an
 * image's id is its manifest digest, every tagged image -- local builds
 * included -- has a matching `repo@sha256:...` digest, and an image whose
 * last name moves to another image (a rebuild, a pull) is gone: it can't
 * be found by id any more, even while a container still runs it.
 *
 * Unknown images are lenient by default: creating or pulling one that was
 * never published makes up a stable image for it (as if the registry had
 * it), so tests that don't care about images needn't set any up.
 */
export class FakeDockerClient implements DockerClient {
  networks = new Map<string, DockerNetworkInfo>();
  networkDriverOptions = new Map<string, NetworkDriverOptions>();
  volumes = new Map<string, DockerVolumeInfo>();
  containers = new Map<string, DockerContainerInfo>();
  details = new Map<string, FakeContainerDetail>();
  /** Every createContainer call's options, in order -- for asserting what was actually requested. */
  createdContainers: CreateContainerOptions[] = [];
  execCalls: Array<{ containerName: string; cmd: string[] }> = [];
  execResult: { exitCode: number; output: string } = { exitCode: 0, output: "ok" };
  /** When set, decides each exec's result (e.g. fail only `caddy validate`); otherwise every exec returns `execResult`. */
  execHandler?: (containerName: string, cmd: string[]) => { exitCode: number; output: string };
  logsCalls: Array<{ id: string; tail: number }> = [];
  logsResult = "";
  statsCalls: string[] = [];
  statsResult: ContainerStats = { cpuPercent: 0, memoryBytes: 0, memoryLimitBytes: 0 };
  /** Local images by id. */
  images = new Map<string, ImageInfo>();
  /** What the simulated registry serves for each tag (normalized `repo:tag`). */
  registry = new Map<string, { id: string; digest: string }>();
  pullCalls: string[] = [];
  registryCalls: string[] = [];
  /** When set, every pull fails with this message. */
  pullError?: string;
  /** When false, pulling or creating from an image the registry doesn't have fails like Docker does. */
  lenientImages = true;
  /** Which of Docker's image stores to behave like (see the class comment). */
  imageStore: "classic" | "containerd" = "classic";
  private nextId = 1;
  private nextBridgeSubnet = 18;
  private bridgeSubnets = new Map<string, string>();

  async findManagedNetworkByName(name: string) {
    const info = this.networks.get(name);
    return info?.labels["wanfw.managed"] === "true" ? info : undefined;
  }

  async createNetwork(name: string, labels: Record<string, string>, driverOptions?: NetworkDriverOptions) {
    if (this.networks.has(name)) throw new Error(`network with name ${name} already exists`);
    const info = { id: `net-${this.nextId++}`, name, labels };
    this.networks.set(name, info);
    if (driverOptions) this.networkDriverOptions.set(name, driverOptions);
    return info;
  }

  async findManagedVolumeByName(name: string) {
    return this.volumes.get(name);
  }

  async createVolume(name: string, labels: Record<string, string>) {
    const info = { name, labels, createdAt: new Date().toISOString() };
    this.volumes.set(name, info);
    return info;
  }

  async findManagedContainerByName(name: string) {
    // Label-filtered like the real client (its Docker API query filters on
    // wanfw.managed=true), so bystander containers are invisible here too --
    // load-bearing for the status socket's logs/stats 404 tests.
    const info = this.containers.get(name);
    return info?.labels["wanfw.managed"] === "true" ? info : undefined;
  }

  async createContainer(options: CreateContainerOptions) {
    if (this.containers.has(options.name)) throw new Error(`Conflict. The container name "/${options.name}" is already in use`);
    if (!(await this.inspectImage(options.image))) await this.pullImage(options.image);
    const image = (await this.inspectImage(options.image))!;
    this.createdContainers.push(options);
    const info: DockerContainerInfo = {
      id: `ctr-${this.nextId++}`,
      name: options.name,
      labels: options.labels,
      networks: [],
      state: "created",
      imageId: image.id,
    };
    this.containers.set(options.name, info);
    this.details.set(info.id, { image: options.image, imageId: image.id, restartCount: 0, attachments: new Map() });
    const primary = options.networkMode ?? options.primaryNetwork;
    if (primary && primary !== "host" && primary !== "none" && !primary.startsWith("container:")) {
      try {
        this.attach(info, primary, options.endpointPin?.network === primary ? options.endpointPin : undefined);
      } catch (err) {
        this.containers.delete(options.name);
        throw err;
      }
    }
    return info;
  }

  async removeContainer(id: string) {
    for (const [name, info] of this.containers) {
      if (info.id === id) this.containers.delete(name);
    }
    this.details.delete(id);
  }

  async startContainer(id: string) {
    for (const info of this.containers.values()) {
      if (info.id === id) info.state = "running";
    }
  }

  async connectNetwork(containerId: string, networkName: string) {
    const info = [...this.containers.values()].find((c) => c.id === containerId);
    if (!info) throw new Error(`No such container: ${containerId}`);
    if (!info.networks.includes(networkName)) this.attach(info, networkName);
  }

  async disconnectNetwork(containerId: string, networkName: string) {
    const info = [...this.containers.values()].find((c) => c.id === containerId);
    if (!info) return;
    info.networks = info.networks.filter((n) => n !== networkName);
    this.details.get(containerId)?.attachments.delete(networkName);
  }

  async exec(containerName: string, cmd: string[]) {
    this.execCalls.push({ containerName, cmd });
    return this.execHandler ? this.execHandler(containerName, cmd) : this.execResult;
  }

  async containerLogs(id: string, tail: number) {
    this.logsCalls.push({ id, tail });
    return this.logsResult;
  }

  async containerStats(id: string) {
    this.statsCalls.push(id);
    return this.statsResult;
  }

  async inspectContainer(name: string): Promise<ContainerInspection | undefined> {
    const info = await this.findManagedContainerByName(name);
    if (!info) return undefined;
    const detail = this.details.get(info.id);
    return {
      id: info.id,
      name: info.name,
      state: info.state,
      ...(detail?.exitCode !== undefined ? { exitCode: detail.exitCode } : {}),
      restartCount: detail?.restartCount ?? 0,
      ...(detail?.health ? { health: detail.health } : {}),
      image: detail?.image ?? "",
      ...(detail?.imageId ? { imageId: detail.imageId } : {}),
      labels: info.labels,
      networks: Object.fromEntries(detail?.attachments ?? []),
    };
  }

  async inspectNetwork(name: string): Promise<NetworkInspection | undefined> {
    const info = await this.findManagedNetworkByName(name);
    if (!info) return undefined;
    const opts = this.networkDriverOptions.get(name);
    return {
      id: info.id,
      name,
      driver: opts?.driver ?? "bridge",
      ...(opts?.parent ? { parent: opts.parent } : {}),
      subnet: this.subnetOf(name),
      ...(opts?.gateway ? { gateway: opts.gateway } : {}),
      ...(opts?.ipRange ? { ipRange: opts.ipRange } : {}),
      containers: [...this.containers.values()].filter((c) => c.networks.includes(name)).map((c) => c.name),
    };
  }

  async listManagedContainers() {
    return [...this.containers.values()].filter((c) => c.labels["wanfw.managed"] === "true");
  }

  async listManagedNetworks() {
    return [...this.networks.values()].filter((n) => n.labels["wanfw.managed"] === "true");
  }

  async listManagedVolumes() {
    return [...this.volumes.values()].filter((v) => v.labels["wanfw.managed"] === "true");
  }

  async removeNetwork(id: string) {
    for (const [name, info] of this.networks) {
      if (info.id !== id) continue;
      const attached = [...this.containers.values()].filter((c) => c.networks.includes(name));
      if (attached.length > 0) throw new Error(`error while removing network: network ${name} id ${id} has active endpoints`);
      this.networks.delete(name);
      this.networkDriverOptions.delete(name);
    }
  }

  async removeVolume(name: string) {
    this.volumes.delete(name);
  }

  async probeMacvlan(_parent: string) {
    return { ok: true, reason: undefined };
  }

  async inspectImage(ref: string): Promise<ImageInfo | undefined> {
    const direct = this.images.get(ref);
    if (direct) return { ...direct };
    const tag = normalizeTag(ref);
    for (const image of this.images.values()) {
      if (image.repoTags.includes(tag) || image.repoDigests.includes(ref)) return { ...image };
    }
    return undefined;
  }

  async pullImage(ref: string): Promise<void> {
    this.pullCalls.push(ref);
    if (this.pullError) throw new Error(this.pullError);
    const at = ref.indexOf("@");
    if (at > 0) {
      // By digest: whatever the registry served under that digest at some point.
      const repo = ref.slice(0, at);
      const digest = ref.slice(at + 1);
      const known = [...this.images.values()].find((i) => i.repoDigests.includes(ref));
      if (known) return;
      const served = [...this.registry.entries()].find(([tag, e]) => e.digest === digest && repoOf(tag) === repo);
      if (!served) {
        if (!this.lenientImages) throw new Error(`manifest for ${ref} not found: manifest unknown`);
        this.storeImage({ id: fakeId(`image:${ref}`), repoTags: [], repoDigests: [ref] });
        return;
      }
      this.storeImage({ id: served[1].id, repoTags: [], repoDigests: [ref] });
      return;
    }
    const tag = normalizeTag(ref);
    let served = this.registry.get(tag);
    if (!served) {
      if (!this.lenientImages) throw new Error(`pull access denied for ${repoOf(tag)}, repository does not exist or may require 'docker login'`);
      const digest = fakeId(`digest:${tag}`);
      served = { id: this.imageStore === "containerd" ? digest : fakeId(`image:${tag}`), digest };
      this.registry.set(tag, served);
    }
    this.moveTag(tag);
    const existing = this.images.get(served.id);
    const digestRef = `${repoOf(tag)}@${served.digest}`;
    this.storeImage({
      id: served.id,
      repoTags: [...new Set([...(existing?.repoTags ?? []), tag])],
      repoDigests: [...new Set([...(existing?.repoDigests ?? []), digestRef])],
    });
  }

  async registryDigest(ref: string): Promise<string> {
    this.registryCalls.push(ref);
    const served = this.registry.get(normalizeTag(ref));
    if (!served) throw new Error(`errors: denied: requested access to the resource is denied`);
    return served.digest;
  }

  async tagImage(id: string, repo: string, tag: string): Promise<void> {
    const image = this.images.get(id);
    if (!image) throw new Error(`No such image: ${id}`);
    const name = `${repo}:${tag}`;
    this.moveTag(name);
    image.repoTags = [...new Set([...image.repoTags, name])];
  }

  async untagImage(ref: string): Promise<void> {
    const name = normalizeTag(ref);
    const image = [...this.images.values()].find((i) => i.repoTags.includes(name));
    if (!image) throw new Error(`No such image: ${ref}`);
    if (image.repoTags.length === 1) {
      const user = [...this.containers.values()].find((c) => c.imageId === image.id);
      if (user) throw new Error(`conflict: unable to remove repository reference "${ref}" (must force) - container ${user.id} is using its referenced image`);
      this.images.delete(image.id);
      return;
    }
    image.repoTags = image.repoTags.filter((t) => t !== name);
  }

  async removeImage(id: string): Promise<void> {
    const image = this.images.get(id);
    if (!image) throw new Error(`No such image: ${id}`);
    const user = [...this.containers.values()].find((c) => c.imageId === id);
    if (user) throw new Error(`conflict: unable to delete ${id.slice(7, 19)} (cannot be forced) - image is being used by running container ${user.id}`);
    if (image.repoTags.length > 1) throw new Error(`conflict: unable to delete ${id.slice(7, 19)} (must be forced) - image is referenced in multiple repositories`);
    this.images.delete(id);
  }
  // -- test helpers ----------------------------------------------------------

  /** Makes the simulated registry serve a new image under `ref`'s tag (what `docker push` would do). Returns its id and digest. */
  publish(ref: string, version: string): { id: string; digest: string } {
    const tag = normalizeTag(ref);
    const digest = fakeId(`digest:${tag}:${version}`);
    const entry = { id: this.imageStore === "containerd" ? digest : fakeId(`image:${tag}:${version}`), digest };
    this.registry.set(tag, entry);
    return entry;
  }

  /** Simulates `docker build -t ref`: a new local-only image that takes the tag. Returns its id. */
  buildLocal(ref: string, version: string): string {
    const tag = normalizeTag(ref);
    const id = fakeId(`local:${tag}:${version}`);
    this.moveTag(tag);
    this.storeImage({ id, repoTags: [tag], repoDigests: this.imageStore === "containerd" ? [`${repoOf(tag)}@${id}`] : [] });
    return id;
  }

  private moveTag(tag: string): void {
    for (const image of [...this.images.values()]) {
      if (!image.repoTags.includes(tag)) continue;
      image.repoTags = image.repoTags.filter((t) => t !== tag);
      if (this.imageStore === "containerd" && image.repoTags.length === 0) this.images.delete(image.id);
    }
  }

  private storeImage(image: ImageInfo): void {
    this.images.set(image.id, image);
  }

  /** Adds an unlabeled bystander container -- used to prove GC never touches non-wanfw-managed objects. */
  addBystanderContainer(name: string): void {
    this.containers.set(name, { id: `bystander-${this.nextId++}`, name, labels: {}, networks: [], state: "running" });
  }

  /** Simulates the container having crashed/exited (or being restarted by its restart policy). */
  setContainerState(name: string, state: string, extra: { exitCode?: number; restartCount?: number; health?: string } = {}): void {
    const info = this.containers.get(name);
    if (!info) throw new Error(`no fake container ${name}`);
    info.state = state;
    const detail = this.details.get(info.id);
    if (detail) Object.assign(detail, extra);
  }

  // -- internals -------------------------------------------------------------

  private subnetOf(network: string): string {
    const opts = this.networkDriverOptions.get(network);
    if (opts?.subnet) return opts.subnet;
    if (opts?.gateway) return `${opts.gateway.split(".").slice(0, 3).join(".")}.0/24`;
    let subnet = this.bridgeSubnets.get(network);
    if (!subnet) {
      subnet = `172.${this.nextBridgeSubnet++}.0.0/24`;
      this.bridgeSubnets.set(network, subnet);
    }
    return subnet;
  }

  private attach(info: DockerContainerInfo, network: string, pin?: { ipv4: string; mac?: string }): void {
    if (!this.networks.has(network)) throw new Error(`network ${network} not found`);
    const opts = this.networkDriverOptions.get(network);
    const subnet = this.subnetOf(network);
    const gateway = opts?.gateway ?? subnet.replace(/\.0\/\d+$/, ".1");
    const taken = new Set(
      [...this.details.values()].map((d) => d.attachments.get(network)?.ipv4).filter((ip): ip is string => Boolean(ip)),
    );
    let ipv4: string;
    if (pin) {
      if (!dockerAllocatableAddresses(subnet, gateway).includes(pin.ipv4)) {
        throw new Error(`Invalid address ${pin.ipv4}: It does not belong to any of this network's subnets`);
      }
      if (taken.has(pin.ipv4)) throw new Error(`Address already in use: ${pin.ipv4}`);
      ipv4 = pin.ipv4;
    } else {
      const free = dockerAllocatableAddresses(subnet, gateway, opts?.ipRange).find((ip) => !taken.has(ip));
      if (!free) throw new Error(`no available IPv4 addresses on this network's address pools: ${network}`);
      ipv4 = free;
    }
    info.networks.push(network);
    this.details.get(info.id)?.attachments.set(network, {
      ipv4,
      ...(pin ? { pinnedIpv4: pin.ipv4 } : {}),
      mac: pin?.mac ?? macForIp(ipv4),
    });
  }
}

function fakeId(seed: string): string {
  return `sha256:${createHash("sha256").update(seed).digest("hex")}`;
}

/** `nginx` -> `nginx:latest`; ids and `repo@digest` refs pass through. */
function normalizeTag(ref: string): string {
  if (ref.startsWith("sha256:") || ref.includes("@")) return ref;
  const lastSlash = ref.lastIndexOf("/");
  return ref.slice(lastSlash + 1).includes(":") ? ref : `${ref}:latest`;
}

function repoOf(tag: string): string {
  const lastSlash = tag.lastIndexOf("/");
  const colon = tag.indexOf(":", lastSlash + 1);
  return colon === -1 ? tag : tag.slice(0, colon);
}
