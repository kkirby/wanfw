import { existsSync } from "node:fs";
import type { StateStore } from "./state-store/store.js";
import type { DockerClient } from "./execute/docker-client.js";
import type { FrameworkStatus } from "./heartbeat.js";
import { EXPOSURE_NETWORK_NAME, PROXY_CONTAINER_NAME, PROXY_IPAM_OWNER, PROXY_IPAM_RANGE } from "./execute/proxy-container.js";

export type DoctorStatus = "pass" | "fail" | "warn" | "info" | "skip";

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  message: string;
}

export interface DoctorDeps {
  dockerSocketPath?: string;
  store: StateStore;
  docker?: DockerClient;
  /** Real Docker-daemon-backed macvlan feasibility check (T5.2's `probeMacvlan`), injected so the check is testable without a live daemon. */
  probeNetwork?: (mode: "macvlan", parent: string) => Promise<{ ok: boolean; reason?: string }>;
  /** pluginhost's `helper.wanIp`/`helper.resolveA` RPCs, injected so doctor is testable without a live pluginhost connection. */
  detectWanIp?: () => Promise<string | undefined>;
  resolveA?: (hostname: string) => Promise<string[]>;
  /** Built-in bundle hashes (id -> sha256, test-only built-ins excluded) in the orchestrator's own image and in the pluginhost's, for the built-in consistency check. */
  orchestratorBuiltinShas?: () => Promise<Record<string, string>>;
  pluginhostBuiltinShas?: () => Promise<Record<string, string>>;
  /** Stored certs with their renewal state, for the `certs` check. */
  listCerts?: () => Array<{ name: string; currentGeneration: number; meta?: { notAfter?: string }; renewal: { consecutiveFailures: number; lastError?: { message: string }; unreferencedSince?: string } }>;
  /** The orchestrator's current framework status (reconcile freshness, last error). */
  heartbeat?: FrameworkStatus;
  /** Whether the pluginhost is connected right now (undefined: unknown in this environment). */
  pluginhostConnected?: boolean;
  /** The per-service status docs OBSERVE wrote. */
  listServiceStatuses?: () => Promise<Array<{ serviceId: string; phase: string; lastError?: { message?: string } }>>;
  /** Asks the bound DNS provider to prove its credentials (read-only `dns.verify`). */
  verifyDns?: (pluginId: string, zone: string) => Promise<{ ok: boolean; message: string }>;
  now?: () => Date;
}

/** The reconcile loop runs on every change and at least every 60s; much older than that means it's stuck. */
const RECONCILE_STALE_MS = 5 * 60_000;

export function reconcileCheck(heartbeat: FrameworkStatus | undefined, now: Date): DoctorCheck {
  if (!heartbeat) return { name: "reconcile", status: "skip", message: "framework status unavailable in this environment" };
  if (!heartbeat.lastRunAt) return { name: "reconcile", status: "warn", message: "no reconcile has finished since the orchestrator started" };
  const ageS = Math.round((now.getTime() - Date.parse(heartbeat.lastRunAt)) / 1000);
  const run = `last reconcile ${ageS}s ago (run #${heartbeat.runCount ?? "?"})`;
  if (heartbeat.phase === "error") {
    const err = heartbeat.lastError;
    return { name: "reconcile", status: "fail", message: `${run} failed: ${err ? `[${err.stage}${err.plugin ? `/${err.plugin}` : ""}] ${err.message}` : "unknown error"}` };
  }
  if (ageS * 1000 > RECONCILE_STALE_MS) {
    return { name: "reconcile", status: "warn", message: `${run} -- it should run at least every minute; is it stuck? Check: docker logs wanfw-orchestrator` };
  }
  return { name: "reconcile", status: "pass", message: `${run}, phase ${heartbeat.phase}` };
}

export function servicesCheck(services: Array<{ serviceId: string; phase: string; lastError?: { message?: string } }>): DoctorCheck {
  if (services.length === 0) return { name: "services", status: "info", message: "no services yet" };
  const by = (phase: string) => services.filter((svc) => svc.phase === phase);
  const describe = (list: typeof services) => list.map((svc) => `${svc.serviceId}${svc.lastError?.message ? ` (${svc.lastError.message})` : ""}`).join("; ");
  const failing = by("error");
  if (failing.length > 0) return { name: "services", status: "fail", message: `failing: ${describe(failing)} -- details: wanfwctl service show <id>` };
  const degraded = by("degraded");
  const waiting = by("pending-approval");
  if (degraded.length > 0) return { name: "services", status: "warn", message: `degraded: ${describe(degraded)}` };
  if (waiting.length > 0) return { name: "services", status: "info", message: `waiting for approval: ${waiting.map((svc) => svc.serviceId).join(", ")} -- run: wanfwctl approve` };
  return { name: "services", status: "pass", message: `${by("live").length} of ${services.length} service(s) live` };
}

export function certsCheck(deps: DoctorDeps, framework: { spec?: { certs?: { mode?: string } } }): DoctorCheck {
  const mode = framework.spec?.certs?.mode;
  const certs = deps.listCerts?.() ?? [];
  const failing = certs.filter((c) => c.renewal.consecutiveFailures > 0 && !c.renewal.unreferencedSince);
  if (failing.length > 0) {
    return {
      name: "certs",
      status: "warn",
      message: `${failing.length} certificate(s) failing to issue/renew: ${failing.map((c) => `${c.name} (${c.renewal.lastError?.message ?? "unknown error"})`).join("; ")} -- retry with \`wanfwctl cert renew <name>\` once fixed`,
    };
  }
  if (mode !== "per-service" && mode !== "wildcard") {
    return {
      name: "certs",
      status: "info",
      message: "no cert mode chosen, so wanfw issues one certificate per service. To use one *.<domain> wildcard instead: wanfwctl config set certs.mode wildcard",
    };
  }
  return { name: "certs", status: "pass", message: `cert mode ${mode}; ${certs.filter((c) => c.currentGeneration > 0).length} certificate(s) stored, none failing` };
}

/**
 * Built-ins: the orchestrator trusts (and auto-upgrades to) its own image's
 * copy of each built-in, while the pluginhost image carries another copy
 * built from the same source. They should be byte-identical; when they
 * aren't (one image rebuilt without the other), say so plainly. Also flags
 * a trusted built-in whose bytes differ from this image's -- normally
 * repaired automatically at boot, so seeing it means the boot-time
 * upgrade was skipped (e.g. an operator's own build of that plugin is
 * trusted instead).
 */
export async function builtinConsistencyCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  if (!deps.orchestratorBuiltinShas) {
    return { name: "builtins", status: "skip", message: "this orchestrator image ships no built-in bundles of its own" };
  }
  const local = await deps.orchestratorBuiltinShas();
  const problems: string[] = [];

  if (deps.pluginhostBuiltinShas) {
    try {
      const remote = await deps.pluginhostBuiltinShas();
      const drifted = Object.keys(local).filter((id) => remote[id] !== undefined && remote[id] !== local[id]);
      if (drifted.length > 0) {
        problems.push(
          `the pluginhost image's built-ins differ from the orchestrator image's (${drifted.join(", ")}) -- rebuild both together: docker compose -f deploy/docker-compose.yml up -d --build`,
        );
      }
    } catch (err) {
      problems.push(`could not list the pluginhost's built-ins: ${(err as Error).message}`);
    }
  }

  const live = deps.store.listTrustRecords();
  const stale = Object.entries(local)
    .map(([id, sha]) => ({ id, sha, trusted: live.filter((r) => r.plugin_id === id).at(-1) }))
    .filter((b) => b.trusted && b.trusted.sha256 !== b.sha)
    .map((b) => b.id);
  if (stale.length > 0) {
    problems.push(
      `trusted bytes for ${stale.join(", ")} differ from this image's built-in -- expected only if you trusted your own build of it; otherwise restart the orchestrator so its boot-time upgrade runs`,
    );
  }

  return problems.length > 0
    ? { name: "builtins", status: "warn", message: problems.join("; ") }
    : { name: "builtins", status: "pass", message: `${Object.keys(local).length} built-in plugin(s) consistent across images and trust` };
}

/**
 * `wanfwctl doctor` (T5.4, §11, §13): every check reports one of
 * `pass`/`fail`/`warn`/`info`/`skip` plus a human-actionable message,
 * never just a boolean -- "structured and actionable" per the plan's own
 * "Done when." Checks that don't apply to the current configuration
 * (e.g. the macvlan probe when the framework is bound to `network-bridge`)
 * report `skip` with a reason, not silently omitted -- an operator
 * running doctor should see the full checklist every time, not wonder
 * why a line disappeared.
 */
export async function runDoctorChecks(deps: DoctorDeps): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // 1. Docker socket reachability -- the orchestrator's own defining
  // capability (§12.5: it's the one holder of /var/run/docker.sock among
  // framework containers).
  if (!deps.dockerSocketPath) {
    checks.push({ name: "docker-socket", status: "fail", message: "no Docker socket path configured" });
  } else if (existsSync(deps.dockerSocketPath)) {
    checks.push({ name: "docker-socket", status: "pass", message: `Docker socket reachable at ${deps.dockerSocketPath}` });
  } else {
    checks.push({ name: "docker-socket", status: "fail", message: `Docker socket not found at ${deps.dockerSocketPath}` });
  }

  // 1a. The pluginhost runs every plugin; without it nothing reconciles.
  if (deps.pluginhostConnected === undefined) {
    checks.push({ name: "pluginhost", status: "skip", message: "pluginhost connection state unavailable in this environment" });
  } else if (deps.pluginhostConnected) {
    checks.push({ name: "pluginhost", status: "pass", message: "pluginhost connected" });
  } else {
    checks.push({ name: "pluginhost", status: "fail", message: "the pluginhost isn't connected, so no plugin can run -- check: docker logs wanfw-pluginhost" });
  }

  // 1b. Built-in bundle consistency (independent of init state).
  checks.push(await builtinConsistencyCheck(deps));

  // 2. Framework document exists.
  const frameworkRaw = deps.store.getFrameworkDoc();
  if (!frameworkRaw) {
    checks.push({ name: "framework-doc", status: "fail", message: "no framework document set -- run `wanfwctl init`" });
    return checks; // every check below needs the framework doc's roles/domain
  }
  checks.push({ name: "framework-doc", status: "pass", message: "framework document is set" });
  checks.push(reconcileCheck(deps.heartbeat, deps.now?.() ?? new Date()));
  if (deps.listServiceStatuses) {
    checks.push(servicesCheck(await deps.listServiceStatuses().catch(() => [])));
  }

  const framework = frameworkRaw as {
    spec?: { domain?: string; roles?: Record<string, string>; network?: { macvlan?: { parent?: string } } };
  };
  const domain = framework.spec?.domain;
  const roles = framework.spec?.roles ?? {};
  const networkProvider = roles.networkProvider;
  const dnsProvider = roles.dnsProvider;

  // 2b. Certificates.
  checks.push(certsCheck(deps, framework as { spec?: { certs?: { mode?: string } } }));

  // 3. Proxy container running.
  const docker = deps.docker;
  if (!docker) {
    checks.push({ name: "proxy-container", status: "skip", message: "Docker client unavailable in this environment" });
  } else {
    try {
      const proxy = await docker.findManagedContainerByName(PROXY_CONTAINER_NAME);
      if (!proxy) {
        checks.push({ name: "proxy-container", status: "fail", message: "wanfw-proxy container does not exist yet -- check `wanfwctl status`" });
      } else if (proxy.state === "running") {
        checks.push({ name: "proxy-container", status: "pass", message: "wanfw-proxy is running" });
      } else {
        checks.push({ name: "proxy-container", status: "fail", message: `wanfw-proxy exists but is not running (state: ${proxy.state})` });
      }
    } catch (err) {
      checks.push({ name: "proxy-container", status: "fail", message: `could not query wanfw-proxy: ${(err as Error).message}` });
    }
  }

  // 3b. Exposure: the network the proxy is published on, and (macvlan) the
  // address it actually has versus the one wanfw allocated for it.
  if (docker) {
    try {
      checks.push(await exposureCheck(docker, deps.store, networkProvider));
    } catch (err) {
      checks.push({ name: "exposure", status: "fail", message: `could not inspect the exposure network: ${(err as Error).message}` });
    }
  }

  // 4. macvlan capability probe (only when macvlan is the bound provider).
  if (networkProvider === "network-macvlan") {
    const parent = framework.spec?.network?.macvlan?.parent;
    if (!parent) {
      checks.push({ name: "macvlan-probe", status: "fail", message: "network-macvlan is bound but no parent interface is configured" });
    } else if (!deps.probeNetwork) {
      checks.push({ name: "macvlan-probe", status: "skip", message: "macvlan probing unavailable in this environment" });
    } else {
      const result = await deps.probeNetwork("macvlan", parent);
      checks.push(
        result.ok
          ? { name: "macvlan-probe", status: "pass", message: `macvlan is usable on interface '${parent}'` }
          : { name: "macvlan-probe", status: "fail", message: result.reason ?? `macvlan is not usable on '${parent}'` },
      );
    }
    checks.push({
      name: "macvlan-hairpin-note",
      status: "info",
      message: `macvlan is active: this host itself cannot reach the proxy's dedicated IP (a macvlan parent can't talk to its own children) -- test from another device on the LAN. To reach it from the host anyway, add a shim: ip link add macvlan-shim link ${framework.spec?.network?.macvlan?.parent ?? "<parent>"} type macvlan mode bridge && ip addr add <a-free-LAN-IP>/32 dev macvlan-shim && ip link set macvlan-shim up && ip route add <proxy-IP>/32 dev macvlan-shim. Health checks and reloads never use the exposure IP, so this only affects your own debugging.`,
    });
  } else {
    checks.push({ name: "macvlan-probe", status: "skip", message: `network provider is '${networkProvider ?? "unset"}', not network-macvlan` });
  }

  // 5. WAN IP detection.
  let wanIp: string | undefined;
  if (!deps.detectWanIp) {
    checks.push({ name: "wan-ip-detect", status: "skip", message: "WAN IP detection unavailable in this environment" });
  } else {
    try {
      wanIp = await deps.detectWanIp();
      checks.push(
        wanIp
          ? { name: "wan-ip-detect", status: "pass", message: `detected WAN IP: ${wanIp}` }
          : { name: "wan-ip-detect", status: "fail", message: "could not detect WAN IP" },
      );
    } catch (err) {
      checks.push({ name: "wan-ip-detect", status: "fail", message: `WAN IP detection failed: ${(err as Error).message}` });
    }
  }

  // 6. WAN IP vs DNS record comparison.
  if (!domain) {
    checks.push({ name: "dns-record-match", status: "skip", message: "no domain configured" });
  } else if (!deps.resolveA) {
    checks.push({ name: "dns-record-match", status: "skip", message: "DNS resolution unavailable in this environment" });
  } else if (!wanIp) {
    checks.push({ name: "dns-record-match", status: "skip", message: "WAN IP not detected, cannot compare" });
  } else {
    const probeHost = `wanfw-doctor-probe.${domain}`;
    const addresses = await deps.resolveA(probeHost).catch((): string[] => []);
    if (addresses.length === 0) {
      checks.push({
        name: "dns-record-match",
        status: "warn",
        message: `no A record found for a *.${domain} test name -- point your wildcard DNS record at ${wanIp} if you haven't yet`,
      });
    } else if (addresses.includes(wanIp)) {
      checks.push({ name: "dns-record-match", status: "pass", message: `*.${domain} resolves to the detected WAN IP (${wanIp})` });
    } else {
      checks.push({
        name: "dns-record-match",
        status: "warn",
        message: `*.${domain} resolves to ${addresses.join(", ")}, not the detected WAN IP (${wanIp}) -- DNS may still be propagating`,
      });
    }
  }

  // 7. DNS provider: a live, read-only credential check when the provider
  // supports `dns.verify` (dns-namecheap does), else just a pointer.
  if (!dnsProvider) {
    checks.push({ name: "dns-provider", status: "skip", message: "no dnsProvider role bound" });
  } else {
    const verified = deps.verifyDns && domain ? await deps.verifyDns(dnsProvider, domain).catch((err: Error) => ({ ok: false, message: err.message })) : undefined;
    if (!verified || /no such task/.test(verified.message)) {
      checks.push({ name: "dns-provider", status: "info", message: `dnsProvider bound to '${dnsProvider}' -- run \`wanfwctl secret list\` to confirm its credentials are set` });
    } else {
      checks.push({ name: "dns-provider", status: verified.ok ? "pass" : "fail", message: `${dnsProvider}: ${verified.message}` });
    }
  }

  return checks;
}

async function exposureCheck(docker: DockerClient, store: StateStore, networkProvider: string | undefined): Promise<DoctorCheck> {
  const network = await docker.inspectNetwork(EXPOSURE_NETWORK_NAME);
  if (!network) return { name: "exposure", status: "fail", message: `${EXPOSURE_NETWORK_NAME} doesn't exist yet -- check \`wanfwctl status\`` };
  const wantDriver = networkProvider === "network-macvlan" ? "macvlan" : "bridge";
  if (network.driver !== wantDriver) {
    return {
      name: "exposure",
      status: "fail",
      message: `${EXPOSURE_NETWORK_NAME} is a ${network.driver} network but ${networkProvider ?? "the provider"} needs ${wantDriver}; the next reconcile recreates it (if it doesn't, check \`wanfwctl status\` for the reason)`,
    };
  }
  const proxy = await docker.inspectContainer(PROXY_CONTAINER_NAME);
  const attachment = proxy?.networks[EXPOSURE_NETWORK_NAME];
  if (!attachment) return { name: "exposure", status: "fail", message: `wanfw-proxy isn't attached to ${EXPOSURE_NETWORK_NAME}` };
  if (wantDriver === "bridge") {
    return { name: "exposure", status: "pass", message: "proxy published on this host's ports 443/80 -- forward WAN:443 and WAN:80 to this host's LAN IP" };
  }
  const allocated = store.getOwnerAllocation(PROXY_IPAM_RANGE, PROXY_IPAM_OWNER)?.ip;
  if (!attachment.ipv4) return { name: "exposure", status: "fail", message: "wanfw-proxy has no address on the macvlan network" };
  if (allocated && attachment.ipv4 !== allocated) {
    return {
      name: "exposure",
      status: "warn",
      message: `wanfw-proxy is at ${attachment.ipv4} but wanfw allocated ${allocated}; the next reconcile re-pins it to ${allocated} -- forward your router there (or pin ${attachment.ipv4} with framework network.macvlan.proxyIp)`,
    };
  }
  return {
    name: "exposure",
    status: attachment.pinnedIpv4 ? "pass" : "warn",
    message: `forward WAN:443 and WAN:80 to ${attachment.ipv4}${attachment.pinnedIpv4 ? " (pinned)" : " -- not pinned yet; the next reconcile pins it at this address"}`,
  };
}
