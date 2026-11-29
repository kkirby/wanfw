import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import { createLogger } from "./logger.js";
import { resolvePaths } from "./paths.js";
import { startHeartbeat, ORCHESTRATOR_VERSION, type HeartbeatState } from "./heartbeat.js";
import { buildStatusSocketRouter, type NudgeState } from "./status-socket.js";
import { buildAdminSocketRouter, type SigningKeyHolder, type PluginConnectionHolder } from "./admin-socket.js";
import { listenOnUnixSocket } from "./uds-server.js";
import { StateStore } from "./state-store/index.js";
import { SigningKeyManager } from "./signing-key.js";
import { AuditLog } from "./audit-log.js";
import { listenPluginSocket } from "./plugin-socket.js";
import type { JsonRpcConnection } from "@wanfw/pluginhost";
import { buildHostApiDispatcher } from "./host-api/index.js";
import { watchDesiredState } from "./desired-state/index.js";
import { publishComposedSchema } from "./composed-schema/index.js";
import {
  ReconcileEngine,
  buildLoadStage,
  buildResolveStage,
  buildPlanStage,
  buildValidateStage,
  buildGateStage,
  buildExecuteStage,
  buildObserveStage,
  buildRealPluginInvoker,
  type GateSnapshotHolder,
  type FrameworkRolesHolder,
} from "./reconciler/index.js";
import { buildRealDockerClient } from "./execute/index.js";
import { listCerts, listStoredCertSummaries, readRenewalState, removeCert, writeRenewalState } from "./certs/store.js";
import { RenewalJob } from "./renewal/job.js";
import { UpdateJob } from "./updates/job.js";
import type { ImageTargetsHolder } from "./reconciler/execute-stage.js";
import { cleanupChallengeRecords } from "./host-api/challenge-cleanup.js";
import { createKeyedMutex } from "./host-api/dispatcher.js";
import type { CertRequirementsHolder } from "./reconciler/plan-stage.js";
import { writePluginStatus } from "./status/plugin-status.js";
import { inFlightInvocations } from "./trust/in-flight.js";
import { adoptRunningProxyAddress } from "./execute/exposure.js";
import { autoRetrustBuiltins, normalizeGrantsToTrustedManifests } from "./trust/trust-flow.js";

const log = createLogger("orchestrator");
const paths = resolvePaths();

// Tolerate a missing framework document: this is pre-init state (T5.3 writes
// the real framework doc later). Initialize data dirs so a fresh volume boots
// cleanly.
for (const dir of [paths.stateDir, paths.statusDir, paths.desiredDir, paths.stagingDir, paths.bundlesDir, paths.secretsDir, paths.certsDir, paths.proxycfgDir]) {
  mkdirSync(dir, { recursive: true });
}

// A placeholder Caddyfile, written unconditionally at boot if none exists
// yet (T4.7 fix, found by live verification): Docker seeds a genuinely
// *empty* named volume from whichever container mounts it first, copying
// in that image's own content at the mount path, owned by that image's own
// uid. An empty directory (just `mkdirSync` above, zero regular files)
// still counts as empty for this purpose -- if the proxy (caddy:2)
// container's read-only mount happens to be created before the
// orchestrator ever writes an actual file into `proxycfgDir`, the volume
// gets seeded with Caddy's own default sample config instead, owned by
// Caddy's uid, and every later orchestrator write fails with EACCES
// forever after (EXECUTE creates the proxy container before it ever
// writes/reloads its config, since the very first reload needs a running
// container to `docker exec` into). Writing one real file here, at boot --
// always before EXECUTE could possibly run -- keeps the volume non-empty
// from the start, so Docker's copy-up seeding never triggers regardless of
// container creation order. EXECUTE overwrites this with the real rendered
// config on its first pass; content doesn't matter, only that a real file
// with real (orchestrator) ownership exists first.
const placeholderCaddyfile = `${paths.proxycfgDir}/Caddyfile`;
if (!existsSync(placeholderCaddyfile)) {
  writeFileSync(placeholderCaddyfile, ":443, :80 {\n\trespond 404\n}\n");
}

log.info("orchestrator starting", { version: ORCHESTRATOR_VERSION });

const stateStore = new StateStore(`${paths.stateDir}/state.sqlite3`);
log.info("state store ready", { path: `${paths.stateDir}/state.sqlite3` });

const signingKeyPath = `${paths.stateDir}/signing.key`;
const signingKeyHolder: SigningKeyHolder = {
  manager: await SigningKeyManager.loadOrCreate(signingKeyPath),
  keyPath: signingKeyPath,
};
log.info("signing key ready", { publicKeyPem: signingKeyHolder.manager.getPublicKeyPem().trim() });

const auditLog = new AuditLog(`${paths.stateDir}/audit.jsonl`, () => signingKeyHolder.manager);
log.info("audit log ready", { path: `${paths.stateDir}/audit.jsonl` });

// Boot-time trust maintenance, before anything can invoke a plugin (see
// trust/trust-flow.ts for both): first repair grants left accumulated by
// the old append-only trust semantics, then upgrade any built-in whose
// bytes in this image differ from what's trusted -- so rebuilding the
// images is all it takes to deploy a fixed built-in plugin.
{
  const trustDeps = {
    store: stateStore,
    signingKey: signingKeyHolder.manager,
    auditLog,
    stagingDir: paths.stagingDir,
    bundlesDir: paths.bundlesDir,
  };
  try {
    for (const repaired of await normalizeGrantsToTrustedManifests(trustDeps)) {
      log.warn("plugin grants repaired to match the trusted manifest", { component: "trust", ...repaired });
    }
    for (const upgraded of await autoRetrustBuiltins(trustDeps, paths.builtinsDir)) {
      log.info("built-in plugin upgraded to this image's version", {
        component: "trust",
        pluginId: upgraded.pluginId,
        version: upgraded.version,
        from: upgraded.from,
        to: upgraded.to,
        ...(upgraded.upgradeDiff ? { capabilityChanges: upgraded.upgradeDiff } : {}),
      });
    }
  } catch (err) {
    log.error("boot-time trust maintenance failed; continuing with the existing trust state", {
      component: "trust",
      error: (err as Error).message,
    });
  }
}

const heartbeatState: HeartbeatState = {
  current: { phase: "pending-init", ts: new Date().toISOString(), version: ORCHESTRATOR_VERSION },
};
const nudgeState: NudgeState = { nudgedAt: null, count: 0 };

const heartbeat = startHeartbeat(paths.statusDir, heartbeatState);

const pluginConnectionHolder: PluginConnectionHolder = {};
const pluginInvoker = buildRealPluginInvoker({
  store: stateStore,
  auditLog,
  pluginConnectionHolder,
  bundlesDir: paths.bundlesDir,
});

const gateSnapshotHolder: GateSnapshotHolder = { services: new Map() };
/** The reconcile journal keeps roughly the last day of execute/observe steps; older rows are pruned in batches after each run. */
const JOURNAL_KEEP_ROWS = 50_000;
const dockerClient = buildRealDockerClient(paths.dockerSocketPath);

// A macvlan proxy created before addresses were pinned has whatever IP
// Docker picked -- which the operator's router is already forwarding to.
// Record that address as the proxy's allocation before the first reconcile
// pins it, so pinning keeps the proxy exactly where it is.
try {
  const adopted = await adoptRunningProxyAddress({ store: stateStore, docker: dockerClient, auditLog });
  if (adopted) log.info("adopted the running proxy's exposure address", { component: "exposure", ...adopted });
} catch (err) {
  log.warn("could not check the running proxy's exposure address", { component: "exposure", error: (err as Error).message });
}
const rolesHolder: FrameworkRolesHolder = { roles: {} };
const certRequirementsHolder: CertRequirementsHolder = {};
let lastRequirementsKey = "";
/** One per-zone lock for every whole-zone DNS write (the host API's DNS broker and the challenge cleanup). */
const zoneLock = createKeyedMutex();

// Cert issuance/renewal runs as its own job (renewal/job.ts), not a stage:
// an ACME order can take minutes and used to hold every reconcile behind it.
const renewalJob = new RenewalJob({
  invokePlugin: pluginInvoker,
  rolesHolder,
  requirementsHolder: certRequirementsHolder,
  readCertMeta: (name) => {
    const meta = listCerts(paths.certsDir).find((c) => c.name === name)?.meta;
    return meta ? { storedAt: meta.storedAt, names: meta.names, ...(meta.notAfter ? { notAfter: meta.notAfter } : {}) } : undefined;
  },
  listCertNames: () => listCerts(paths.certsDir).map((c) => c.name),
  readRenewalState: (name) => readRenewalState(paths.certsDir, name),
  writeRenewalState: (name, state) => writeRenewalState(paths.certsDir, name, state),
  removeCert: (name) => removeCert(paths.certsDir, name),
  onCertIssued: () => void reconcileEngine.trigger("cert-issued"),
  cleanupChallengeRecords: (since) => cleanupChallengeRecords({ store: stateStore, pluginInvoker, rolesHolder, zoneLock }, since),
  log,
  // Default 2 minutes between automatic issuance attempts (ACME rate limits);
  // the Pebble test overlay shortens it.
  minSpacingMs: Number(process.env.WANFW_CERT_MIN_SPACING_MS) || 120_000,
});

// Image updates (updates/job.ts): checks each service's image per its update
// policy, installs updates (auto, or on request), watches and rolls back.
const imageTargets: ImageTargetsHolder = { targets: new Map(), serviceIds: new Set(), ready: false };
const updateJob = new UpdateJob({
  store: stateStore,
  docker: dockerClient,
  targets: imageTargets,
  statusDir: paths.statusDir,
  log,
  auditLog,
  onPinChanged: () => void reconcileEngine.trigger("image-update"),
  readServiceError: (serviceId) => {
    try {
      const doc = JSON.parse(readFileSync(join(paths.statusDir, "services", `${serviceId}.json`), "utf8")) as { lastError?: { message?: string } };
      return doc.lastError?.message;
    } catch {
      return undefined;
    }
  },
  // The integration suite shortens these.
  ...(Number(process.env.WANFW_UPDATE_TICK_MS) ? { tickMs: Number(process.env.WANFW_UPDATE_TICK_MS) } : {}),
  ...(Number(process.env.WANFW_UPDATE_WATCH_MS) ? { watchMs: Number(process.env.WANFW_UPDATE_WATCH_MS) } : {}),
});

// Reconcile engine (T3.4-T3.9): level-triggered, single-flight, coalescing.
// Every stage is real now (T3.1/T3.3/T3.5-T3.9) -- load, resolve, plan,
// validate, gate, execute, observe -- the full pipeline shape from §7.
const reconcileEngine = new ReconcileEngine({
  stages: [
    buildLoadStage({ desiredDir: paths.desiredDir, bundlesDir: paths.bundlesDir, store: stateStore, rolesHolder, log }),
    buildResolveStage({ desiredDir: paths.desiredDir, bundlesDir: paths.bundlesDir, store: stateStore }),
    buildPlanStage({ invokePlugin: pluginInvoker, listStoredCerts: () => listStoredCertSummaries(paths.certsDir), requirementsHolder: certRequirementsHolder }),
    buildValidateStage({ store: stateStore }),
    buildGateStage({ store: stateStore }, gateSnapshotHolder),
    buildExecuteStage({
      store: stateStore,
      docker: dockerClient,
      proxycfgDir: paths.proxycfgDir,
      certsVolumeName: paths.certsVolumeName,
      proxycfgVolumeName: paths.proxycfgVolumeName,
      imageTargets,
    }),
    buildObserveStage({
      store: stateStore,
      docker: dockerClient,
      statusDir: paths.statusDir,
      hostLanIp: process.env.WANFW_HOST_LAN_IP || undefined,
      gateSnapshotHolder,
      readRenewalState: (name) => readRenewalState(paths.certsDir, name),
    }),
  ],
  log,
  degradationSources: [() => renewalJob.degradedReason()],
  onOutcome: (outcome) => {
    const succeeded = outcome.phase === "live" || outcome.phase === "degraded";
    heartbeatState.current = {
      phase: outcome.phase,
      ts: outcome.completedAt,
      version: heartbeatState.current.version,
      lastError: outcome.lastError, // cleared (undefined) on a successful outcome, not carried over
      lastRunAt: outcome.completedAt,
      lastSuccessAt: succeeded ? outcome.completedAt : heartbeatState.current.lastSuccessAt,
      runCount: outcome.runCount,
      lastTrigger: outcome.triggers.join(","),
      serviceErrorCount: outcome.serviceErrors.length,
      stageDurationsMs: outcome.stageDurationsMs,
    };
    const requirementsKey = JSON.stringify(certRequirementsHolder.current?.certs.map((c) => [c.certName, c.names]) ?? []);
    if (requirementsKey !== lastRequirementsKey) {
      lastRequirementsKey = requirementsKey;
      void renewalJob.kick("requirements-changed");
    }
    try {
      stateStore.pruneJournal(JOURNAL_KEEP_ROWS);
    } catch (err) {
      log.warn("journal prune failed", { error: (err as Error).message });
    }
  },
});

const statusServer: Server = listenOnUnixSocket(
  buildStatusSocketRouter(heartbeatState, nudgeState, {
    store: stateStore,
    stagingDir: paths.stagingDir,
    statusDir: paths.statusDir,
    secretsDir: paths.secretsDir,
    certsDir: paths.certsDir,
    gateSnapshotHolder,
    auditLog,
    pluginConnectionHolder,
    docker: dockerClient,
    dockerSocketPath: paths.dockerSocketPath ?? "/var/run/docker.sock",
    probeNetwork: (mode, parent) => dockerClient.probeMacvlan(parent),
    onNudge: () => void reconcileEngine.trigger("nudge"),
    recentRuns: (limit) => reconcileEngine.recentOutcomes(limit),
    onCertForceRetry: () => void renewalJob.kick("force-retry", { bypassSpacing: true }),
    updates: updateJob,
  }),
  paths.statusSocketPath,
  0o660,
);
log.info("status socket listening", { path: paths.statusSocketPath });

const adminServer: Server = listenOnUnixSocket(
  buildAdminSocketRouter({
    heartbeat: heartbeatState,
    signingKeyHolder,
    store: stateStore,
    auditLog,
    pluginConnectionHolder,
    stagingDir: paths.stagingDir,
    bundlesDir: paths.bundlesDir,
    statusDir: paths.statusDir,
    secretsDir: paths.secretsDir,
    certsDir: paths.certsDir,
    gateSnapshotHolder,
    onApprovalChange: () => void reconcileEngine.trigger("plan-approve"),
    onCertChange: () => void reconcileEngine.trigger("cert-rollback"),
    onFrameworkChange: () => void reconcileEngine.trigger("framework-set"),
    docker: dockerClient,
    // Matches dockerode's own default (buildRealDockerClient passes
    // paths.dockerSocketPath straight through to `new Docker({socketPath})`,
    // which falls back to this exact path itself when undefined) -- the
    // doctor check needs a real path string to `existsSync` against, not
    // "let the client library figure it out."
    dockerSocketPath: paths.dockerSocketPath ?? "/var/run/docker.sock",
    probeNetwork: (mode, parent) => dockerClient.probeMacvlan(parent),
    builtinsDir: paths.builtinsDir,
    onCertRenewRequested: () => void renewalJob.kick("cert-renew", { bypassSpacing: true }),
    onReconcileRequested: () => void reconcileEngine.trigger("wanfwctl"),
    updates: updateJob,
  }),
  paths.adminSocketPath,
  0o600,
);
log.info("admin socket listening", { path: paths.adminSocketPath });

const hostApiDispatch = buildHostApiDispatcher({
  store: stateStore,
  log,
  secretsDir: paths.secretsDir,
  certsDir: paths.certsDir,
  bundlesDir: paths.bundlesDir,
  rolesHolder,
  pluginInvoker,
  onCertChange: () => void reconcileEngine.trigger("cert-store"),
  probeNetwork: (mode, parent) => dockerClient.probeMacvlan(parent),
  writePluginStatus: (doc) => writePluginStatus(paths.statusDir, doc),
  inFlight: inFlightInvocations,
  zoneLock,
});
let markPluginhostConnected: () => void = () => {};
const pluginhostConnected = new Promise<void>((resolve) => (markPluginhostConnected = resolve));
const pluginServer = listenPluginSocket(
  paths.pluginSocketPath,
  log,
  (connection: JsonRpcConnection) => {
    connection.registerMethod("host.call", hostApiDispatch);
    pluginConnectionHolder.connection = connection;
    markPluginhostConnected();
  },
  (connection: JsonRpcConnection) => {
    // Only forget the connection if it's the one that closed: a pluginhost
    // restart can connect anew before the old socket's close fires, and
    // clearing unconditionally then left the orchestrator with no
    // connection at all ("pluginhost unreachable") until the next reconnect.
    if (pluginConnectionHolder.connection === connection) pluginConnectionHolder.connection = undefined;
  },
);
log.info("plugin socket listening", { path: paths.pluginSocketPath });

// Boot reconcile only once everything it (and its operators) need is up.
// It used to run before the plugin socket even existed -- so every restart
// with a framework doc reported `error: pluginhost unreachable` until the
// next 60s tick -- and before the status/admin sockets opened, so tier1
// and wanfwctl saw "orchestrator unreachable" for as long as the first
// run took. Now: sockets open first, then wait (bounded) for the
// pluginhost to dial in, then reconcile.
const PLUGINHOST_CONNECT_WAIT_MS = 30_000;
const connectedInTime = await Promise.race([
  pluginhostConnected.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), PLUGINHOST_CONNECT_WAIT_MS).unref()),
]);
if (!connectedInTime) {
  log.warn("pluginhost has not connected yet; reconciling anyway (plugin-backed stages will fail until it does)", {
    waitedMs: PLUGINHOST_CONNECT_WAIT_MS,
  });
}

// Published before the first reconcile so tier1's service form works while it runs.
await publishComposedSchema(stateStore, paths.bundlesDir, paths.statusDir);
log.info("composed schema published", { path: `${paths.statusDir}/schema.json` });

const desiredStateWatcher = watchDesiredState(paths.desiredDir, () => void reconcileEngine.trigger("desired-state-change"));
await reconcileEngine.trigger("boot");

// 60s timer trigger (§7): catches drift the watcher might miss (e.g. some
// mount types don't propagate inotify events reliably) and time-based
// conditions like cert renewal windows.
const timerTrigger = setInterval(() => void reconcileEngine.trigger("timer"), 60_000);

// Cert issuance/renewal: first pass right after the boot reconcile (so the
// requirements exist), then every 60s.
renewalJob.start();
void renewalJob.kick("boot");
updateJob.start();
void updateJob.kick();

function shutdown(signal: string): void {
  log.info("shutting down", { signal });
  heartbeat.stop();
  clearInterval(timerTrigger);
  renewalJob.stop();
  updateJob.stop();
  void desiredStateWatcher.stop();
  statusServer.close();
  adminServer.close();
  pluginServer.close();
  stateStore.close();
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
