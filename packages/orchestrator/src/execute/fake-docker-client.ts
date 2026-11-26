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
  NetworkDriverOptions,
  NetworkInspection,
} from "./docker-client.js";

interface FakeContainerDetail {
  image: string;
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
 * - removing a network that still has containers attached fails.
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
    this.createdContainers.push(options);
    const info: DockerContainerInfo = { id: `ctr-${this.nextId++}`, name: options.name, labels: options.labels, networks: [], state: "created" };
    this.containers.set(options.name, info);
    this.details.set(info.id, { image: options.image, restartCount: 0, attachments: new Map() });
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

  // -- test helpers ----------------------------------------------------------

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
