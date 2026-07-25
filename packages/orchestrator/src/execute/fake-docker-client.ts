import type {
  ContainerStats,
  CreateContainerOptions,
  DockerClient,
  DockerContainerInfo,
  DockerNetworkInfo,
  DockerVolumeInfo,
  NetworkDriverOptions,
} from "./docker-client.js";

/** In-memory fake for unit-testing ensure.ts primitives without a live Docker daemon. */
export class FakeDockerClient implements DockerClient {
  networks = new Map<string, DockerNetworkInfo>();
  networkDriverOptions = new Map<string, NetworkDriverOptions>();
  volumes = new Map<string, DockerVolumeInfo>();
  containers = new Map<string, DockerContainerInfo>();
  execCalls: Array<{ containerName: string; cmd: string[] }> = [];
  execResult: { exitCode: number; output: string } = { exitCode: 0, output: "ok" };
  logsCalls: Array<{ id: string; tail: number }> = [];
  logsResult = "";
  statsCalls: string[] = [];
  statsResult: ContainerStats = { cpuPercent: 0, memoryBytes: 0, memoryLimitBytes: 0 };
  private nextId = 1;

  async findManagedNetworkByName(name: string) {
    return this.networks.get(name);
  }

  async createNetwork(name: string, labels: Record<string, string>, driverOptions?: NetworkDriverOptions) {
    const info = { id: `net-${this.nextId++}`, name, labels };
    this.networks.set(name, info);
    if (driverOptions) this.networkDriverOptions.set(name, driverOptions);
    return info;
  }

  async findManagedVolumeByName(name: string) {
    return this.volumes.get(name);
  }

  async createVolume(name: string, labels: Record<string, string>) {
    const info = { name, labels };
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
    const info: DockerContainerInfo = { id: `ctr-${this.nextId++}`, name: options.name, labels: options.labels, networks: [], state: "created" };
    this.containers.set(options.name, info);
    return info;
  }

  async removeContainer(id: string) {
    for (const [name, info] of this.containers) {
      if (info.id === id) this.containers.delete(name);
    }
  }

  async startContainer(id: string) {
    for (const info of this.containers.values()) {
      if (info.id === id) info.state = "running";
    }
  }

  async connectNetwork(containerId: string, networkName: string) {
    for (const info of this.containers.values()) {
      if (info.id === containerId && !info.networks.includes(networkName)) {
        info.networks.push(networkName);
      }
    }
  }

  async exec(containerName: string, cmd: string[]) {
    this.execCalls.push({ containerName, cmd });
    return this.execResult;
  }

  async containerLogs(id: string, tail: number) {
    this.logsCalls.push({ id, tail });
    return this.logsResult;
  }

  async containerStats(id: string) {
    this.statsCalls.push(id);
    return this.statsResult;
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
      if (info.id === id) this.networks.delete(name);
    }
  }

  async removeVolume(name: string) {
    this.volumes.delete(name);
  }

  async probeMacvlan(parent: string) {
    return { ok: true, reason: undefined };
  }

  /** Adds an unlabeled bystander container -- used to prove GC never touches non-wanfw-managed objects. */
  addBystanderContainer(name: string): void {
    this.containers.set(name, { id: `bystander-${this.nextId++}`, name, labels: {}, networks: [], state: "running" });
  }
}
