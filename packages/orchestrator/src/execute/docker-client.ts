import Docker from "dockerode";

/**
 * Narrow seam over dockerode (§7 EXECUTE, ADR-9). Kept as an interface so
 * the primitives in ensure.ts are unit-testable against a fake without a
 * live Docker daemon; buildRealDockerClient() is the only file that touches
 * the dockerode package directly.
 */
export interface DockerNetworkInfo {
  id: string;
  name: string;
  labels: Record<string, string>;
}

export interface DockerVolumeInfo {
  name: string;
  labels: Record<string, string>;
  /** When Docker created the volume (ISO 8601), if reported. */
  createdAt?: string;
}

export interface DockerContainerInfo {
  id: string;
  name: string;
  labels: Record<string, string>;
  networks: string[];
  state: string;
  /** The exact image the container runs (`sha256:...`), whatever name it was created from. */
  imageId?: string;
}

/** One local image, as `docker image inspect` reports it. */
export interface ImageInfo {
  /** The image's own id (`sha256:...`). */
  id: string;
  /** Names that currently point at it (`repo:tag`); empty once a newer pull or build takes the tag. */
  repoTags: string[];
  /** `repo@sha256:...` for every registry it was pulled from; empty for images built locally. */
  repoDigests: string[];
  created?: string;
}

export interface CreateContainerOptions {
  name: string;
  image: string;
  cmd?: string[];
  entrypoint?: string[];
  env?: Record<string, string>;
  mounts?: Array<{ type: "volume" | "bind"; source: string; target: string; readOnly?: boolean }>;
  devices?: string[];
  networkMode?: string;
  ports?: number[];
  capAdd?: string[];
  privileged?: boolean;
  securityOpt?: string[];
  user?: string;
  readOnlyRootfs?: boolean;
  memory?: number; // bytes
  cpus?: number;
  labels: Record<string, string>;
  restartPolicy?: string;
  primaryNetwork?: string;
  /**
   * A fixed address (and optionally MAC) on one network, applied at create
   * time via NetworkingConfig.EndpointsConfig. Core-only: used for the
   * proxy's exposure network, never derived from a plugin-emitted
   * ContainerSpec. Without it Docker picks any free address in the
   * network's range -- which is how the macvlan proxy's real IP drifted
   * from the one wanfw allocated, and moved on every recreate.
   */
  endpointPin?: EndpointPin;
}

export interface EndpointPin {
  network: string;
  ipv4: string;
  mac?: string;
}

export interface NetworkDriverOptions {
  driver?: string;
  parent?: string;
  /** The network's full Subnet -- for macvlan, the real LAN CIDR. Defaults to the /24 containing `gateway` for framework docs that predate `network.macvlan.subnet`. */
  subnet?: string;
  /** wanfw's own reserved slice (§8.4), applied as the network's `IPRange` so Docker's own allocation stays inside it. */
  ipRange?: string;
  gateway?: string;
}

/** One container's attachment to one network, as Docker reports it. */
export interface ContainerNetworkAttachment {
  /** The address the container actually has on this network. */
  ipv4?: string;
  /** The address explicitly requested at create/connect time (IPAMConfig), if any -- empty means Docker picked `ipv4` itself. */
  pinnedIpv4?: string;
  mac?: string;
}

export interface ContainerInspection {
  id: string;
  name: string;
  /** Docker's state string: created, running, restarting, exited, ... */
  state: string;
  exitCode?: number;
  restartCount: number;
  startedAt?: string;
  /** Healthcheck status (healthy/unhealthy/starting), when the image defines one. */
  health?: string;
  image: string;
  /** The exact image the container runs (`sha256:...`). */
  imageId?: string;
  labels: Record<string, string>;
  networks: Record<string, ContainerNetworkAttachment>;
}

export interface NetworkInspection {
  id: string;
  name: string;
  driver: string;
  parent?: string;
  subnet?: string;
  gateway?: string;
  ipRange?: string;
  /** Names of every container attached (managed or not). */
  containers: string[];
}

/** One-shot CPU/memory snapshot of a managed container (`GET /containers/:name/stats`). */
export interface ContainerStats {
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
}

export interface DockerClient {
  findManagedNetworkByName(name: string): Promise<DockerNetworkInfo | undefined>;
  /**
   * `driverOptions` (T5.2/T5.5 real-hardware fix): omitted for the common
   * case (every `wanfw_svc_<id>` network, and any provider's exposure
   * network before this fix existed) and Docker defaults to `bridge`.
   * `network-macvlan`'s plan carries its own `driver: "macvlan"` +
   * `parent` + the reserved range's subnet/gateway -- found missing
   * entirely by live verification against real hardware with a real
   * VLAN: this method never read or forwarded any of that, so the
   * exposure network silently came up as an ordinary bridge network even
   * when macvlan was the bound provider and every other macvlan check
   * (T5.2's probe, T5.4's doctor) was passing.
   */
  createNetwork(name: string, labels: Record<string, string>, driverOptions?: NetworkDriverOptions): Promise<DockerNetworkInfo>;

  findManagedVolumeByName(name: string): Promise<DockerVolumeInfo | undefined>;
  createVolume(name: string, labels: Record<string, string>): Promise<DockerVolumeInfo>;

  findManagedContainerByName(name: string): Promise<DockerContainerInfo | undefined>;
  createContainer(options: CreateContainerOptions): Promise<DockerContainerInfo>;
  removeContainer(id: string): Promise<void>;
  startContainer(id: string): Promise<void>;
  connectNetwork(containerId: string, networkName: string): Promise<void>;
  disconnectNetwork(containerId: string, networkName: string): Promise<void>;
  exec(containerName: string, cmd: string[]): Promise<{ exitCode: number; output: string }>;

  /** Full detail for one `wanfw.managed=true` container (undefined for anything unmanaged or missing). */
  inspectContainer(name: string): Promise<ContainerInspection | undefined>;
  /** Full detail for one `wanfw.managed=true` network (undefined for anything unmanaged or missing). */
  inspectNetwork(name: string): Promise<NetworkInspection | undefined>;

  /** OBSERVE/GC (§7, ADR-9): every list here is scoped to `wanfw.managed=true` -- unlabeled bystanders are structurally invisible, never queried. */
  listManagedContainers(): Promise<DockerContainerInfo[]>;
  listManagedNetworks(): Promise<DockerNetworkInfo[]>;
  listManagedVolumes(): Promise<DockerVolumeInfo[]>;

  /**
   * Read-only observability for the status socket (docs/internal/t6-decisions.md
   * decision 3). Both take a container *id* -- callers resolve names via
   * `findManagedContainerByName` first, so unmanaged bystanders stay
   * structurally invisible (no code path hands an arbitrary name to
   * dockerode). Logs are the last `tail` lines, stdout+stderr interleaved,
   * timestamps on, demuxed from Docker's multiplexed stream framing; stats
   * are a single non-streaming snapshot.
   */
  containerLogs(id: string, tail: number): Promise<string>;
  containerStats(id: string): Promise<ContainerStats>;
  removeNetwork(id: string): Promise<void>;
  removeVolume(name: string): Promise<void>;

  /** A local image by tag, `repo@digest` or id; undefined if Docker doesn't have it. */
  inspectImage(ref: string): Promise<ImageInfo | undefined>;
  /** `docker pull` (the daemon does the network access; the orchestrator itself has none). */
  pullImage(ref: string): Promise<void>;
  /**
   * The digest the registry currently serves for a tag, asked through the
   * daemon (`GET /distribution/<ref>/json`) -- one manifest lookup, no
   * layers downloaded. For a multi-arch image this is the index digest,
   * the same value a pull records in RepoDigests.
   */
  registryDigest(ref: string): Promise<string>;
  /** Removes an image by id. Never forced: Docker refuses if a container still uses it or several names point at it. */
  removeImage(id: string): Promise<void>;
  /** `docker tag <id> repo:tag` (moves the tag if another image had it). */
  tagImage(id: string, repo: string, tag: string): Promise<void>;
  /** `docker rmi repo:tag`: drops the name; the image goes too if that was its last name and nothing uses it. Never forced. */
  untagImage(ref: string): Promise<void>;

  /**
   * `net.probeNetwork` (T5.2, ADR-1): attempts to actually create a
   * throwaway macvlan network on `parent`, then immediately removes it --
   * the only way to know for real whether macvlan works on a given host
   * interface (MAC filtering, no promiscuous mode, a WiFi uplink, etc. all
   * surface here as a Docker daemon error, not something inferable any
   * other way). The daemon validates against the *host's* real NIC
   * regardless of the orchestrator container's own network namespace
   * (`network_mode: "none"`, §12.5) -- this is a Docker API call over the
   * Unix socket, not something requiring the caller's own network access.
   * A syntactically valid but unrealistic throwaway subnet is fine: the
   * daemon still validates real parent-interface capability at creation
   * time regardless of whether the subnet reflects anything real.
   */
  probeMacvlan(parent: string): Promise<{ ok: boolean; reason?: string }>;
}

const MANAGED_LABEL = "wanfw.managed";

/**
 * The /24 containing `gateway` (e.g. `10.0.5.1` -> `10.0.5.0/24`). Docker's
 * real macvlan driver requires the network's own `Gateway` to fall inside
 * its declared `Subnet` -- found live against real hardware: wanfw's own
 * "reserved CIDR slice outside the DHCP pool" (e.g. `10.0.5.240/29`,
 * §8.4's own wording) *never* contains the real LAN gateway by
 * construction (the whole point of reserving a slice is that it's a small
 * range away from where DHCP and the gateway already live), so declaring
 * that slice directly as `Subnet` is rejected outright by the daemon
 * (`invalid gateway ...: parent subnet ... doesn't contain this address`).
 * The correct shape is the network's `Subnet` = the real LAN's full /24,
 * `Gateway` = the real gateway, and the reserved slice expressed via
 * `IPRange` instead -- which restricts Docker's own address allocation to
 * just that slice without changing what the network itself spans.
 * Assumes a /24 LAN, true for the overwhelming majority of home/small-
 * business networks (and the wizard's own prompt example, `192.168.1.x`,
 * assumes the same) -- a real limitation for anyone running a differently-
 * sized LAN, but not one this fix needs to solve to be a real improvement
 * over "never actually creates a macvlan network at all."
 */
export function containingSlash24(ip: string): string {
  const octets = ip.split(".");
  return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
}

/**
 * Docker attach/logs multiplex framing: when a container has no TTY, the
 * Engine API interleaves stdout/stderr as frames with an 8-byte header --
 * stream byte (0/1/2), three zero bytes, then a u32be payload length. With
 * a TTY the same endpoint returns raw bytes with no framing at all, and
 * dockerode's types don't tell you which you got. This helper detects a
 * plausible frame header and demuxes; anything else passes through raw.
 * Pure and exported for unit tests -- the only risky part of log fetching.
 */
export function demuxDockerLogs(buf: Buffer): string {
  const looksFramed = (b: Buffer, offset: number): boolean =>
    b.length >= offset + 8 &&
    (b[offset] === 0 || b[offset] === 1 || b[offset] === 2) &&
    b[offset + 1] === 0 &&
    b[offset + 2] === 0 &&
    b[offset + 3] === 0;

  if (!looksFramed(buf, 0)) return buf.toString("utf8");

  const parts: string[] = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    if (!looksFramed(buf, offset)) {
      // Mid-stream framing violation: safer to emit the remainder raw than
      // to silently drop it.
      parts.push(buf.subarray(offset).toString("utf8"));
      break;
    }
    const length = buf.readUInt32BE(offset + 4);
    const start = offset + 8;
    parts.push(buf.subarray(start, Math.min(start + length, buf.length)).toString("utf8"));
    offset = start + length;
  }
  return parts.join("");
}

export function buildRealDockerClient(socketPath?: string): DockerClient {
  const docker = socketPath ? new Docker({ socketPath }) : new Docker();

  return {
    async findManagedNetworkByName(name) {
      const networks = await docker.listNetworks({ filters: JSON.stringify({ label: [`${MANAGED_LABEL}=true`], name: [name] }) });
      const match = networks.find((n) => n.Name === name);
      if (!match) return undefined;
      return { id: match.Id, name: match.Name, labels: match.Labels ?? {} };
    },

    async createNetwork(name, labels, driverOptions) {
      const created = await docker.createNetwork({
        Name: name,
        Labels: labels,
        CheckDuplicate: true,
        Driver: driverOptions?.driver,
        Options: driverOptions?.parent ? { parent: driverOptions.parent } : undefined,
        IPAM: driverOptions?.gateway
          ? {
              Config: [
                {
                  Subnet: driverOptions.subnet ?? containingSlash24(driverOptions.gateway),
                  Gateway: driverOptions.gateway,
                  ...(driverOptions.ipRange ? { IPRange: driverOptions.ipRange } : {}),
                },
              ],
            }
          : undefined,
      });
      return { id: created.id, name, labels };
    },

    async findManagedVolumeByName(name) {
      const { Volumes } = await docker.listVolumes({ filters: JSON.stringify({ label: [`${MANAGED_LABEL}=true`], name: [name] }) });
      const match = (Volumes ?? []).find((v) => v.Name === name);
      if (!match) return undefined;
      return { name: match.Name, labels: match.Labels ?? {} };
    },

    async createVolume(name, labels) {
      const created = await docker.createVolume({ Name: name, Labels: labels });
      return { name: created.Name, labels };
    },

    async findManagedContainerByName(name) {
      const containers = await docker.listContainers({
        all: true,
        filters: JSON.stringify({ label: [`${MANAGED_LABEL}=true`], name: [`^/${name}$`] }),
      });
      const match = containers.find((c) => c.Names.includes(`/${name}`));
      if (!match) return undefined;
      return {
        id: match.Id,
        name,
        labels: match.Labels ?? {},
        networks: Object.keys(match.NetworkSettings?.Networks ?? {}),
        state: match.State,
        ...(match.ImageID ? { imageId: match.ImageID } : {}),
      };
    },

    async createContainer(options) {
      // Inspect, not a `reference` list filter: the image may be named by
      // id (`sha256:...`) or `repo@digest`, which that filter doesn't match.
      if (!(await this.inspectImage(options.image))) await this.pullImage(options.image);
      // Structured HostConfig.Mounts, not the legacy Binds string array:
      // Binds is bind-mount-shaped and (contrary to the CLI's `-v` shorthand
      // translation) does not reliably attach named volumes when driving
      // the Engine API directly -- discovered live when a "volume" mount
      // silently produced no external mount at all, leaving the container
      // seeing its own image layer at that path instead of the shared
      // volume (T3.12).
      const mounts = (options.mounts ?? []).map((m) => ({
        Type: m.type,
        Source: m.source,
        Target: m.target,
        ReadOnly: m.readOnly ?? false,
      }));
      const pin = options.endpointPin;
      const container = await docker.createContainer({
        name: options.name,
        Image: options.image,
        // Both the endpoint-level MAC (API >= 1.44) and the deprecated
        // container-level one (older daemons) -- Docker accepts both when
        // they agree.
        ...(pin?.mac ? { MacAddress: pin.mac } : {}),
        ...(pin
          ? {
              NetworkingConfig: {
                EndpointsConfig: {
                  [pin.network]: { IPAMConfig: { IPv4Address: pin.ipv4 }, ...(pin.mac ? { MacAddress: pin.mac } : {}) },
                },
              },
            }
          : {}),
        Cmd: options.cmd,
        Entrypoint: options.entrypoint,
        Env: options.env ? Object.entries(options.env).map(([k, v]) => `${k}=${v}`) : undefined,
        User: options.user,
        Labels: options.labels,
        ExposedPorts: options.ports
          ? Object.fromEntries(options.ports.map((p) => [`${p}/tcp`, {}]))
          : undefined,
        HostConfig: {
          Mounts: mounts.length > 0 ? mounts : undefined,
          Devices: (options.devices ?? []).map((d) => ({ PathOnHost: d, PathInContainer: d, CgroupPermissions: "rwm" })),
          NetworkMode: options.networkMode ?? options.primaryNetwork,
          PortBindings: options.ports
            ? Object.fromEntries(options.ports.map((p) => [`${p}/tcp`, [{ HostPort: String(p) }]]))
            : undefined,
          CapAdd: options.capAdd,
          Privileged: options.privileged,
          SecurityOpt: options.securityOpt,
          ReadonlyRootfs: options.readOnlyRootfs,
          Memory: options.memory,
          NanoCpus: options.cpus ? Math.round(options.cpus * 1e9) : undefined,
          RestartPolicy: options.restartPolicy ? { Name: options.restartPolicy } : undefined,
        },
      });
      return { id: container.id, name: options.name, labels: options.labels, networks: [], state: "created" };
    },

    async removeContainer(id) {
      const container = docker.getContainer(id);
      try {
        await container.stop({ t: 10 });
      } catch {
        // already stopped
      }
      await container.remove({ force: true });
    },

    async startContainer(id) {
      await docker.getContainer(id).start();
    },

    async connectNetwork(containerId, networkName) {
      const networks = await docker.listNetworks({ filters: JSON.stringify({ name: [networkName] }) });
      const net = networks.find((n) => n.Name === networkName);
      if (!net) throw new Error(`network ${networkName} not found`);
      await docker.getNetwork(net.Id).connect({ Container: containerId });
    },

    async disconnectNetwork(containerId, networkName) {
      const networks = await docker.listNetworks({ filters: JSON.stringify({ name: [networkName] }) });
      const net = networks.find((n) => n.Name === networkName);
      if (!net) return;
      await docker.getNetwork(net.Id).disconnect({ Container: containerId, Force: true });
    },

    async inspectContainer(name) {
      const listed = await this.findManagedContainerByName(name);
      if (!listed) return undefined;
      const info = await docker.getContainer(listed.id).inspect();
      const networks: Record<string, ContainerNetworkAttachment> = {};
      for (const [netName, ep] of Object.entries(info.NetworkSettings?.Networks ?? {})) {
        const endpoint = ep as { IPAddress?: string; MacAddress?: string; IPAMConfig?: { IPv4Address?: string } | null };
        networks[netName] = {
          ...(endpoint.IPAddress ? { ipv4: endpoint.IPAddress } : {}),
          ...(endpoint.IPAMConfig?.IPv4Address ? { pinnedIpv4: endpoint.IPAMConfig.IPv4Address } : {}),
          ...(endpoint.MacAddress ? { mac: endpoint.MacAddress } : {}),
        };
      }
      return {
        id: info.Id,
        name,
        state: info.State?.Status ?? "unknown",
        ...(typeof info.State?.ExitCode === "number" ? { exitCode: info.State.ExitCode } : {}),
        restartCount: info.RestartCount ?? 0,
        ...(info.State?.StartedAt && !info.State.StartedAt.startsWith("0001-") ? { startedAt: info.State.StartedAt } : {}),
        ...(info.State?.Health?.Status ? { health: info.State.Health.Status } : {}),
        image: info.Config?.Image ?? "",
        ...(info.Image ? { imageId: info.Image } : {}),
        labels: info.Config?.Labels ?? {},
        networks,
      };
    },

    async inspectNetwork(name) {
      const listed = await this.findManagedNetworkByName(name);
      if (!listed) return undefined;
      const info = await docker.getNetwork(listed.id).inspect();
      const ipam = (info.IPAM?.Config ?? [])[0] as { Subnet?: string; Gateway?: string; IPRange?: string } | undefined;
      return {
        id: info.Id,
        name: info.Name,
        driver: info.Driver,
        ...(info.Options?.parent ? { parent: info.Options.parent } : {}),
        ...(ipam?.Subnet ? { subnet: ipam.Subnet } : {}),
        ...(ipam?.Gateway ? { gateway: ipam.Gateway } : {}),
        ...(ipam?.IPRange ? { ipRange: ipam.IPRange } : {}),
        containers: Object.values((info.Containers ?? {}) as Record<string, { Name?: string }>).map((c) => c.Name ?? ""),
      };
    },

    async listManagedContainers() {
      const containers = await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${MANAGED_LABEL}=true`] }) });
      return containers.map((c) => ({
        id: c.Id,
        name: c.Names[0]?.replace(/^\//, "") ?? c.Id,
        labels: c.Labels ?? {},
        networks: Object.keys(c.NetworkSettings?.Networks ?? {}),
        state: c.State,
        ...(c.ImageID ? { imageId: c.ImageID } : {}),
      }));
    },

    async listManagedNetworks() {
      const networks = await docker.listNetworks({ filters: JSON.stringify({ label: [`${MANAGED_LABEL}=true`] }) });
      return networks.map((n) => ({ id: n.Id, name: n.Name, labels: n.Labels ?? {} }));
    },

    async listManagedVolumes() {
      const { Volumes } = await docker.listVolumes({ filters: JSON.stringify({ label: [`${MANAGED_LABEL}=true`] }) });
      return (Volumes ?? []).map((v) => ({
        name: v.Name,
        labels: v.Labels ?? {},
        ...((v as { CreatedAt?: string }).CreatedAt ? { createdAt: (v as { CreatedAt?: string }).CreatedAt } : {}),
      }));
    },

    async removeNetwork(id) {
      await docker.getNetwork(id).remove();
    },

    async removeVolume(name) {
      await docker.getVolume(name).remove();
    },

    async inspectImage(ref) {
      try {
        const info = await docker.getImage(ref).inspect();
        return {
          id: info.Id,
          repoTags: info.RepoTags ?? [],
          repoDigests: info.RepoDigests ?? [],
          ...(info.Created ? { created: info.Created } : {}),
        };
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) return undefined;
        throw err;
      }
    },

    async pullImage(ref) {
      await new Promise<void>((resolve, reject) => {
        docker.pull(ref, (err: Error | null, stream: NodeJS.ReadableStream) => {
          if (err) return reject(err);
          docker.modem.followProgress(stream, (progressErr: Error | null) => (progressErr ? reject(progressErr) : resolve()));
        });
      });
    },

    async registryDigest(ref) {
      const info = await docker.getImage(ref).distribution();
      const digest = info?.Descriptor?.digest;
      if (!digest) throw new Error(`the registry returned no digest for ${ref}`);
      return digest;
    },

    async removeImage(id) {
      await docker.getImage(id).remove({ force: false });
    },

    async tagImage(id, repo, tag) {
      await docker.getImage(id).tag({ repo, tag });
    },

    async untagImage(ref) {
      await docker.getImage(ref).remove({ force: false });
    },

    async probeMacvlan(parent) {
      const probeName = `wanfw-macvlan-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        const created = await docker.createNetwork({
          Name: probeName,
          Driver: "macvlan",
          Options: { parent },
          // Link-local, deliberately unrealistic (§8.4's own reserved-range
          // guidance is about the *real* macvlan network, not this
          // throwaway probe) -- the daemon still validates real parent
          // capability at creation time regardless of subnet realism.
          IPAM: { Config: [{ Subnet: "169.254.100.0/24" }] },
        });
        await docker.getNetwork(created.id).remove();
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: (err as Error).message };
      }
    },

    async containerLogs(id, tail) {
      // With follow:false the Engine API returns the whole log as one
      // buffer, but dockerode's overload types claim a stream on some
      // versions -- hence the runtime Buffer check instead of a cast-and-hope.
      const raw: unknown = await docker.getContainer(id).logs({
        follow: false,
        stdout: true,
        stderr: true,
        tail,
        timestamps: true,
      });
      if (Buffer.isBuffer(raw)) return demuxDockerLogs(raw);
      if (typeof raw === "string") return raw;
      // Stream fallback (older dockerode typings/behavior): drain it.
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        const stream = raw as NodeJS.ReadableStream;
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => resolve());
        stream.on("error", reject);
      });
      return demuxDockerLogs(Buffer.concat(chunks));
    },

    async containerStats(id) {
      const stats = (await docker.getContainer(id).stats({ stream: false })) as {
        cpu_stats?: { cpu_usage?: { total_usage?: number; percpu_usage?: number[] }; system_cpu_usage?: number; online_cpus?: number };
        precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
        memory_stats?: { usage?: number; limit?: number };
      };
      const cpuDelta = (stats.cpu_stats?.cpu_usage?.total_usage ?? 0) - (stats.precpu_stats?.cpu_usage?.total_usage ?? 0);
      const systemDelta = (stats.cpu_stats?.system_cpu_usage ?? 0) - (stats.precpu_stats?.system_cpu_usage ?? 0);
      const cpuCount = stats.cpu_stats?.online_cpus ?? stats.cpu_stats?.cpu_usage?.percpu_usage?.length ?? 1;
      const cpuPercent = cpuDelta > 0 && systemDelta > 0 ? (cpuDelta / systemDelta) * cpuCount * 100 : 0;
      return {
        cpuPercent,
        memoryBytes: stats.memory_stats?.usage ?? 0,
        memoryLimitBytes: stats.memory_stats?.limit ?? 0,
      };
    },

    async exec(containerName, cmd) {
      const container = docker.getContainer(containerName);
      const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
      const stream = await exec.start({});
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => resolve());
        stream.on("error", reject);
      });
      const inspect = await exec.inspect();
      return { exitCode: inspect.ExitCode ?? 0, output: Buffer.concat(chunks).toString("utf8") };
    },
  };
}

export { MANAGED_LABEL };
