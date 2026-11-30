import { readdir, readFile } from "node:fs/promises";
import { dropPinName } from "./updates/pins.js";
import { UpdateError, type UpdateJob } from "./updates/job.js";
import { join } from "node:path";
import { JsonUdsRouter } from "./uds-server.js";
import type { HeartbeatState } from "./heartbeat.js";
import { SigningKeyManager } from "./signing-key.js";
import type { StateStore } from "./state-store/store.js";
import type { AuditLog } from "./audit-log.js";
import type { JsonRpcConnection } from "@wanfw/pluginhost";
import {
  listStagedBundles,
  trustStagedBundle,
  trustBuiltin,
  untrustPlugin,
  readLocalBuiltins,
  TrustFlowError,
  type TrustFlowDeps,
  type BundleFile,
  invokeTrustedPlugin,
  limitsForTask,
} from "./trust/index.js";
import type { Manifest } from "@wanfw/core-schemas";
import { publishComposedSchema } from "./composed-schema/index.js";
import { canonicalApprovalPayload } from "./signing-key.js";
import type { GateSnapshotHolder } from "./reconciler/index.js";
import { putSecret, unsetSecret, listSecrets } from "./secrets/store.js";
import { clearRenewalBackoff, listCerts, rollbackCert } from "./certs/store.js";
import { validateEnvelope } from "./desired-state/index.js";
import type { DockerClient } from "./execute/docker-client.js";
import { runDoctorChecks } from "./doctor.js";
import { readExposureStatus } from "./execute/exposure.js";

/** Mutable holder so `key import`/`key rotate` can swap the live manager instance. */
export interface SigningKeyHolder {
  manager: SigningKeyManager;
  keyPath: string;
}

/** Mutable holder for the (at most one) pluginhost's persistent connection. */
export interface PluginConnectionHolder {
  connection?: JsonRpcConnection;
}

/** What the sockets need from the image updater. */
export type UpdateControl = Pick<UpdateJob, "snapshot" | "check" | "apply" | "rollback">;

const SERVICE_ID = /^[a-z0-9][a-z0-9-]*$/;

/** Maps updater errors to HTTP: unknown service 404, not possible right now 409, Docker/registry failure 502. */
export function updateErrorResponse(err: unknown): { status: number; body: { error: string; message: string } } {
  if (err instanceof UpdateError) {
    const status = err.code === "not-found" ? 404 : err.code === "conflict" ? 409 : 502;
    return { status, body: { error: err.code, message: err.message } };
  }
  return { status: 500, body: { error: "internal", message: (err as Error).message } };
}

export interface AdminSocketDeps {
  heartbeat: HeartbeatState;
  signingKeyHolder: SigningKeyHolder;
  store: StateStore;
  auditLog: AuditLog;
  pluginConnectionHolder: PluginConnectionHolder;
  stagingDir: string;
  bundlesDir: string;
  statusDir: string;
  secretsDir: string;
  certsDir: string;
  gateSnapshotHolder: GateSnapshotHolder;
  onApprovalChange?: () => void;
  onCertChange?: () => void;
  /** Triggers a reconcile after the framework doc changes (T5.3, docs/internal/t5.3-decisions.md) -- same pattern as onApprovalChange/onCertChange. */
  onFrameworkChange?: () => void;
  /** `wanfwctl reconcile`: run a reconcile now instead of waiting for the next trigger. */
  onReconcileRequested?: () => void;
  /** T5.4 `wanfwctl doctor` deps -- optional so every pre-T5.4 caller/test keeps compiling unchanged; GET /doctor degrades each affected check to `skip` rather than erroring when omitted. */
  docker?: DockerClient;
  dockerSocketPath?: string;
  probeNetwork?: (mode: "macvlan", parent: string) => Promise<{ ok: boolean; reason?: string }>;
  /** `wanfwctl cert renew <name>`: the renewal job is kicked so the retry happens now, not at the next 60s tick. */
  onCertRenewRequested?: (name: string) => void;
  /** The image updater (`wanfwctl updates`, `update`, `update check`, `update rollback`). */
  updates?: UpdateControl;
  /** The orchestrator image's own built-in bundles. When present (every real deployment), `trust-builtins` trusts these bytes rather than the pluginhost's copy -- the same source boot-time built-in upgrades use. */
  builtinsDir?: string;
}

/**
 * Admin socket (§2.3): every security mutation lives here (trust, grant,
 * approve, secrets, key ops). Routes accumulate task by task (T2.x-T6.x).
 * Every mutation writes an audit entry before responding.
 */
export function buildAdminSocketRouter(deps: AdminSocketDeps): JsonUdsRouter {
  const router = new JsonUdsRouter();
  const { heartbeat, signingKeyHolder, store, auditLog } = deps;

  const trustDeps = (): TrustFlowDeps => ({
    store,
    signingKey: signingKeyHolder.manager,
    auditLog,
    stagingDir: deps.stagingDir,
    bundlesDir: deps.bundlesDir,
  });

  // `exposure`: where the proxy is actually reachable, so `wanfwctl status`
  // answers "what do I forward my router to?" without asking Docker.
  router.register("GET", "/status", async () => ({
    status: 200,
    body: { ...heartbeat.current, exposure: await readExposureStatus(deps.statusDir) },
  }));

  router.register("GET", "/key", async () => ({
    status: 200,
    body: { publicKeyPem: signingKeyHolder.manager.getPublicKeyPem() },
  }));

  router.register("POST", "/key/rotate", async () => {
    await signingKeyHolder.manager.rotate();
    signingKeyHolder.manager.reSignAll(store);
    auditLog.append({ type: "key.rotate", details: {} });
    return { status: 200, body: { publicKeyPem: signingKeyHolder.manager.getPublicKeyPem() } };
  });

  router.register("POST", "/key/import", async ({ body }) => {
    const { privateKeyPem } = (body ?? {}) as { privateKeyPem?: string };
    if (!privateKeyPem) {
      return { status: 400, body: { error: "usage", message: "privateKeyPem is required" } };
    }
    signingKeyHolder.manager = await SigningKeyManager.importFrom(signingKeyHolder.keyPath, privateKeyPem);
    auditLog.append({ type: "key.import", details: {} });
    return { status: 200, body: { publicKeyPem: signingKeyHolder.manager.getPublicKeyPem() } };
  });

  router.register("GET", "/audit", async () => ({
    status: 200,
    body: { entries: auditLog.readAll() },
  }));

  router.register("POST", "/audit/verify", async () => ({
    status: 200,
    body: auditLog.verify(),
  }));

  router.register("GET", "/plugins", async ({ req }) => {
    const url = new URL(req.url ?? "/", "http://unix");
    if (url.searchParams.get("pending") === "true") {
      const staged = await listStagedBundles(deps.stagingDir);
      return { status: 200, body: { staged } };
    }
    const trusted = store.listTrustRecords();
    return { status: 200, body: { trusted } };
  });

  router.register("GET", "/plugins/:id", async ({ params }) => {
    const trusted = store.listTrustRecords().filter((r) => r.plugin_id === params.id);
    if (trusted.length === 0) {
      return { status: 404, body: { error: "not_found", message: `no trusted plugin ${params.id}` } };
    }
    const grants = store.listGrants(params.id!);
    return { status: 200, body: { trusted, grants } };
  });

  router.register("POST", "/plugins/trust", async ({ body }) => {
    const { id, sha256 } = (body ?? {}) as { id?: string; sha256?: string };
    if (!id || !sha256) {
      return { status: 400, body: { error: "usage", message: "id and sha256 are required" } };
    }
    try {
      const result = await trustStagedBundle(trustDeps(), id, sha256);
      await publishComposedSchema(store, deps.bundlesDir, deps.statusDir);
      return { status: 200, body: result };
    } catch (err) {
      if (err instanceof TrustFlowError) {
        return { status: 409, body: { error: "refused", message: err.message } };
      }
      throw err;
    }
  });

  router.register("POST", "/plugins/trust-builtins", async ({ body }) => {
    // `ids` (T5.3): trust exactly these built-ins (what `wanfwctl init`
    // sends). Without it (`--builtin-all`), every PRODUCTION built-in is
    // trusted -- test-only ones (manifest `testOnly`, e.g. dns-mock for
    // the Pebble harness) only with an explicit `includeTestOnly`, so the
    // documented "re-trust everything" command can never put a mock DNS
    // provider on a real deployment.
    const { ids, includeTestOnly } = (body ?? {}) as { ids?: string[]; includeTestOnly?: boolean };

    let builtins: Array<{ id: string; version: string; manifest: Manifest; sha256: string; files?: BundleFile[] }> = deps.builtinsDir
      ? await readLocalBuiltins(deps.builtinsDir)
      : [];
    const fromPluginhost = builtins.length === 0;
    if (fromPluginhost) {
      // Fallback for an orchestrator image that predates shipping its own
      // built-ins: ask the pluginhost, as before.
      const connection = deps.pluginConnectionHolder.connection;
      if (!connection) {
        return { status: 502, body: { error: "pluginhost_unreachable", message: "no active pluginhost connection" } };
      }
      builtins = (await connection.call("builtins.list")) as typeof builtins;
    }

    const filtered = ids
      ? builtins.filter((b) => ids.includes(b.id))
      : builtins.filter((b) => includeTestOnly || !b.manifest.testOnly);
    const results = [];
    for (const builtin of filtered) {
      let files = builtin.files;
      if (!files) {
        const connection = deps.pluginConnectionHolder.connection;
        if (!connection) {
          return { status: 502, body: { error: "pluginhost_unreachable", message: "no active pluginhost connection" } };
        }
        files = ((await connection.call("builtins.read", { id: builtin.id })) as { files: BundleFile[] }).files;
      }
      const result = await trustBuiltin(trustDeps(), {
        id: builtin.id,
        version: builtin.version,
        manifest: builtin.manifest,
        sha256: builtin.sha256,
        files,
      });
      results.push(result);
    }
    await publishComposedSchema(store, deps.bundlesDir, deps.statusDir);
    return { status: 200, body: { trusted: results, source: fromPluginhost ? "pluginhost" : "orchestrator-image" } };
  });

  // WAN IP detection (T5.3, §11 init): the pluginhost's `helper.wanIp` RPC
  // (a real outbound HTTP call) is the only real network egress in this
  // whole system (the orchestrator itself has none, §12.5) -- exposed here
  // purely so `wanfwctl init` can print the real detected WAN IP alongside
  // the DNS-record instructions, never used by the reconcile pipeline
  // itself.
  router.register("GET", "/network/wan-ip", async () => {
    const connection = deps.pluginConnectionHolder.connection;
    if (!connection) {
      return { status: 502, body: { error: "pluginhost_unreachable", message: "no active pluginhost connection" } };
    }
    try {
      const result = (await connection.call("helper.wanIp")) as { ip?: string };
      return { status: 200, body: { ip: result.ip ?? null } };
    } catch (err) {
      return { status: 502, body: { error: "wan_ip_detect_failed", message: (err as Error).message } };
    }
  });

  // T5.4 `wanfwctl doctor`: reuses the same `helper.wanIp`/`helper.resolveA`
  // pluginhost RPCs and the same `probeMacvlan` real Docker-daemon check
  // T5.2's `net.probeNetwork` already established, wrapped so a missing
  // pluginhost connection degrades individual checks to `skip` rather than
  // failing the whole report.
  router.register("GET", "/doctor", async () => {
    const connection = deps.pluginConnectionHolder.connection;
    const productionShas = (builtins: Array<{ id: string; sha256: string; manifest?: { testOnly?: boolean } }>) =>
      Object.fromEntries(builtins.filter((b) => !b.manifest?.testOnly).map((b) => [b.id, b.sha256]));
    const checks = await runDoctorChecks({
      dockerSocketPath: deps.dockerSocketPath,
      store,
      docker: deps.docker,
      probeNetwork: deps.probeNetwork,
      listCerts: () => listCerts(deps.certsDir),
      orchestratorBuiltinShas: deps.builtinsDir
        ? async () => productionShas(await readLocalBuiltins(deps.builtinsDir!))
        : undefined,
      pluginhostBuiltinShas: connection
        ? async () => productionShas((await connection.call("builtins.list")) as Array<{ id: string; sha256: string; manifest?: { testOnly?: boolean } }>)
        : undefined,
      detectWanIp: connection
        ? async () => {
            const result = (await connection.call("helper.wanIp")) as { ip?: string };
            return result.ip;
          }
        : undefined,
      resolveA: connection
        ? async (hostname: string) => {
            const result = (await connection.call("helper.resolveA", { hostname })) as { addresses?: string[] };
            return result.addresses ?? [];
          }
        : undefined,
      heartbeat: deps.heartbeat.current,
      pluginhostConnected: Boolean(connection),
      listServiceStatuses: async () => {
        const dir = join(deps.statusDir, "services");
        const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json"));
        const docs = await Promise.all(files.map((f) => readFile(join(dir, f), "utf8").then((raw) => JSON.parse(raw)).catch(() => undefined)));
        return docs.filter(Boolean);
      },
      verifyDns: connection
        ? async (pluginId, zone) => {
            const invokeDeps = { store, auditLog, pluginConnectionHolder: deps.pluginConnectionHolder, bundlesDir: deps.bundlesDir };
            const out = await invokeTrustedPlugin(invokeDeps, pluginId, "dns.verify", { zone }, limitsForTask("dns.verify"));
            if (!out.ok) return { ok: false, message: out.error?.message ?? "dns.verify failed" };
            const result = out.result as { zone?: string; records?: number };
            return { ok: true, message: `credentials work; ${result.zone} has ${result.records} DNS records` };
          }
        : undefined,
    });
    return { status: 200, body: { checks } };
  });

  // T5.3 wizard pre-flight (mutation-free despite being POST, same shape as
  // status-socket's /validate): lets `wanfwctl init` check a candidate
  // macvlan parent interface actually works *before* writing the framework
  // document, using the same real Docker-daemon throwaway-network probe
  // `/doctor`'s macvlan-probe check already relies on. Without this, a wrong
  // interface was only ever discovered after the fact, manually, via a
  // separate `wanfwctl doctor` run.
  router.register("POST", "/network/probe-macvlan", async ({ body }) => {
    const { parent } = (body ?? {}) as { parent?: string };
    if (!parent) return { status: 400, body: { error: "usage", message: "body must include 'parent'" } };
    if (!deps.probeNetwork) return { status: 200, body: { ok: true, reason: "probe unavailable in this environment -- skipped" } };
    const result = await deps.probeNetwork("macvlan", parent);
    return { status: 200, body: result };
  });

  // Full teardown (operator-requested, not GC): `docker compose down` only
  // ever sees what's declared in the compose file -- every core-authority
  // object the orchestrator creates directly via the Docker API (the proxy
  // container, the exposure network, every `wanfw_svc_<id>` network, and
  // any deploy-docker-managed volume) is invisible to compose entirely
  // (ADR-9: never written to the compose file), so `compose down` alone
  // always leaves them behind. This removes every `wanfw.managed=true`
  // object compose can't see, in GC's own dependency order (containers,
  // then networks, then volumes) -- run before `docker compose down` (add
  // `-v` there too for a full wipe of the compose-declared state/certs/
  // secrets volumes). `removeVolumes` defaults to false: even for an
  // intentional uninstall, destroying real service data should be an
  // explicit, separate opt-in, not a side effect of tearing down
  // containers/networks. `dryRun` lists what *would* be removed without
  // touching anything, so the CLI can show the plan before asking to
  // confirm.
  router.register("POST", "/uninstall", async ({ body }) => {
    const { removeVolumes, dryRun } = (body ?? {}) as { removeVolumes?: boolean; dryRun?: boolean };
    if (!deps.docker) {
      return { status: 501, body: { error: "docker_unavailable", message: "no Docker client configured" } };
    }

    const containers = await deps.docker.listManagedContainers();
    const networks = await deps.docker.listManagedNetworks();
    const volumes = removeVolumes ? await deps.docker.listManagedVolumes() : [];

    if (!dryRun) {
      for (const c of containers) await deps.docker.removeContainer(c.id);
      for (const n of networks) await deps.docker.removeNetwork(n.id);
      for (const v of volumes) await deps.docker.removeVolume(v.name);
      // wanfw's own names for service images (the images themselves stay, as they always have).
      for (const pin of store.listImagePins()) {
        for (const which of ["current", "previous", "pinning"] as const) await dropPinName(deps.docker, pin.service_id, which);
      }
      auditLog.append({
        type: "framework.uninstall",
        details: {
          removedContainers: containers.map((c) => c.name),
          removedNetworks: networks.map((n) => n.name),
          removedVolumes: volumes.map((v) => v.name),
        },
      });
    }

    return {
      status: 200,
      body: {
        containers: containers.map((c) => c.name),
        networks: networks.map((n) => n.name),
        volumes: volumes.map((v) => v.name),
      },
    };
  });

  router.register("POST", "/plugins/untrust", async ({ body }) => {
    const { id } = (body ?? {}) as { id?: string };
    if (!id) {
      return { status: 400, body: { error: "usage", message: "id is required" } };
    }
    try {
      untrustPlugin(trustDeps(), id);
      await publishComposedSchema(store, deps.bundlesDir, deps.statusDir);
      return { status: 200, body: { pluginId: id, untrusted: true } };
    } catch (err) {
      if (err instanceof TrustFlowError) {
        return { status: 404, body: { error: "not_found", message: err.message } };
      }
      throw err;
    }
  });

  router.register("POST", "/plugins/:id/invoke", async ({ params, body }) => {
    const { task, input, limits } = (body ?? {}) as {
      task?: string;
      input?: unknown;
      limits?: { wallMs?: number; memMb?: number; cpuSeconds?: number };
    };
    if (!task) {
      return { status: 400, body: { error: "usage", message: "task is required" } };
    }
    const invokeDeps = { store, auditLog, pluginConnectionHolder: deps.pluginConnectionHolder, bundlesDir: deps.bundlesDir };
    try {
      const result = await invokeTrustedPlugin(
        invokeDeps,
        params.id!,
        task,
        input ?? {},
        limitsForTask(task, limits),
      );
      return { status: 200, body: result };
    } catch (err) {
      if (err instanceof TrustFlowError) {
        return { status: 404, body: { error: "not_found", message: err.message } };
      }
      return { status: 502, body: { error: "invoke_failed", message: (err as Error).message } };
    }
  });

  router.register("GET", "/plans", async ({ req }) => {
    const url = new URL(req.url ?? "/", "http://unix");
    const all = [...deps.gateSnapshotHolder.services.values()];
    const plans = url.searchParams.get("pending") === "true" ? all.filter((s) => !s.approved) : all;
    return { status: 200, body: { plans } };
  });

  router.register("GET", "/plans/:id", async ({ params }) => {
    const plan = deps.gateSnapshotHolder.services.get(params.id!);
    if (!plan) return { status: 404, body: { error: "not_found", message: `no gated plan for service ${params.id}` } };
    return { status: 200, body: plan };
  });

  router.register("POST", "/plans/approve", async ({ body }) => {
    const { serviceId, projectionHash } = (body ?? {}) as { serviceId?: string; projectionHash?: string };
    let plan = projectionHash
      ? [...deps.gateSnapshotHolder.services.values()].find((s) => s.projectionHash === projectionHash)
      : serviceId
        ? deps.gateSnapshotHolder.services.get(serviceId)
        : undefined;
    if (!plan) {
      return { status: 404, body: { error: "not_found", message: "no matching pending plan (it may already be approved, or the reconciler hasn't produced it yet)" } };
    }

    const payload = canonicalApprovalPayload(plan.projectionHash, plan.serviceId, plan.humanRendering);
    store.insertApproval({
      projection_hash: plan.projectionHash,
      service_id: plan.serviceId,
      human_rendering: plan.humanRendering,
      sig: signingKeyHolder.manager.sign(payload),
      approved_at: new Date().toISOString(),
    });
    auditLog.append({ type: "plan.approve", details: { serviceId: plan.serviceId, projectionHash: plan.projectionHash } });
    deps.onApprovalChange?.();
    return { status: 200, body: { approved: true, serviceId: plan.serviceId, projectionHash: plan.projectionHash } };
  });

  router.register("POST", "/plans/revoke", async ({ body }) => {
    const { projectionHash } = (body ?? {}) as { projectionHash?: string };
    if (!projectionHash) {
      return { status: 400, body: { error: "usage", message: "projectionHash is required" } };
    }
    store.revokeApproval(projectionHash);
    auditLog.append({ type: "plan.revoke", details: { projectionHash } });
    deps.onApprovalChange?.();
    return { status: 200, body: { revoked: true, projectionHash } };
  });

  router.register("GET", "/secrets", async () => ({
    status: 200,
    body: { secrets: listSecrets(deps.secretsDir) }, // names + lastRotated only, never values (§12.4)
  }));

  router.register("POST", "/secrets", async ({ body }) => {
    const { name, value } = (body ?? {}) as { name?: string; value?: string };
    if (!name || value === undefined) {
      return { status: 400, body: { error: "usage", message: "name and value are required" } };
    }
    putSecret(deps.secretsDir, name, value);
    auditLog.append({ type: "secret.set", details: { name } }); // value never logged
    return { status: 200, body: { name, set: true } };
  });

  router.register("POST", "/secrets/unset", async ({ body }) => {
    const { name } = (body ?? {}) as { name?: string };
    if (!name) {
      return { status: 400, body: { error: "usage", message: "name is required" } };
    }
    unsetSecret(deps.secretsDir, name);
    auditLog.append({ type: "secret.unset", details: { name } });
    return { status: 200, body: { name, unset: true } };
  });

  router.register("GET", "/certs", async () => ({
    status: 200,
    body: { certs: listCerts(deps.certsDir) },
  }));

  router.register("POST", "/certs/:name/rollback", async ({ params }) => {
    const name = params.name;
    if (!name) {
      return { status: 400, body: { error: "usage", message: "name is required" } };
    }
    try {
      const rolledBackTo = rollbackCert(deps.certsDir, name);
      auditLog.append({ type: "cert.rollback", details: { name, rolledBackTo } });
      deps.onCertChange?.();
      return { status: 200, body: { name, rolledBackTo } };
    } catch (err) {
      return { status: 400, body: { error: "rollback-failed", message: (err as Error).message } };
    }
  });

  // -- read-only service views for wanfwctl (services / service show / logs) --
  router.register("GET", "/services", async () => {
    const dir = join(deps.statusDir, "services");
    const files = await readdir(dir).catch(() => [] as string[]);
    const services = [];
    for (const f of files.filter((name) => name.endsWith(".json")).sort()) {
      try {
        services.push(JSON.parse(await readFile(join(dir, f), "utf8")));
      } catch {
        // a half-written doc is skipped; the next OBSERVE rewrites it
      }
    }
    return { status: 200, body: { services } };
  });

  router.register("GET", "/services/:id", async ({ params }) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(params.id ?? "")) return { status: 400, body: { error: "usage", message: "invalid service id" } };
    try {
      return { status: 200, body: JSON.parse(await readFile(join(deps.statusDir, "services", `${params.id}.json`), "utf8")) };
    } catch {
      return { status: 404, body: { error: "not_found", message: `no status for service '${params.id}' (does it exist? has a reconcile run since it was added?)` } };
    }
  });

  // Logs of a wanfw-managed container only (findManagedContainerByName never sees anything else).
  router.register("GET", "/containers/:name/logs", async ({ params, req }) => {
    if (!deps.docker) return { status: 503, body: { error: "unavailable", message: "no Docker client in this environment" } };
    const container = await deps.docker.findManagedContainerByName(params.name ?? "");
    if (!container) return { status: 404, body: { error: "not_found", message: `no wanfw-managed container named '${params.name}'` } };
    const tail = Math.min(5000, Math.max(1, Number(new URL(req.url ?? "/", "http://unix").searchParams.get("tail")) || 200));
    return { status: 200, body: { logs: await deps.docker.containerLogs(container.id, tail) } };
  });

  router.register("POST", "/reconcile", async () => {
    deps.onReconcileRequested?.();
    return { status: 200, body: { requested: true } };
  });

  // -- image updates ------------------------------------------------------------
  router.register("GET", "/updates", async () => {
    if (!deps.updates) return { status: 503, body: { error: "unavailable", message: "image updater not wired" } };
    return { status: 200, body: deps.updates.snapshot() };
  });

  // Check now (one service, or every service whose updates aren't off).
  router.register("POST", "/updates/check", async ({ body }) => {
    if (!deps.updates) return { status: 503, body: { error: "unavailable", message: "image updater not wired" } };
    const serviceId = (body as { serviceId?: unknown } | undefined)?.serviceId;
    if (serviceId !== undefined && (typeof serviceId !== "string" || !SERVICE_ID.test(serviceId))) {
      return { status: 400, body: { error: "usage", message: "serviceId must be a service id" } };
    }
    try {
      return { status: 200, body: { services: await deps.updates.check(serviceId as string | undefined) } };
    } catch (err) {
      return updateErrorResponse(err);
    }
  });

  router.register("POST", "/updates/:id/apply", async ({ params }) => {
    if (!deps.updates) return { status: 503, body: { error: "unavailable", message: "image updater not wired" } };
    const id = params.id!;
    if (!SERVICE_ID.test(id)) return { status: 400, body: { error: "usage", message: "not a service id" } };
    try {
      return { status: 200, body: await deps.updates.apply(id, "wanfwctl") };
    } catch (err) {
      return updateErrorResponse(err);
    }
  });

  router.register("POST", "/updates/:id/rollback", async ({ params }) => {
    if (!deps.updates) return { status: 503, body: { error: "unavailable", message: "image updater not wired" } };
    const id = params.id!;
    if (!SERVICE_ID.test(id)) return { status: 400, body: { error: "usage", message: "not a service id" } };
    try {
      return { status: 200, body: await deps.updates.rollback(id) };
    } catch (err) {
      return updateErrorResponse(err);
    }
  });

  // Retry a cert's issuance now: clears its failure backoff and kicks the
  // renewal job. Can't make a healthy, not-yet-due cert renew early.
  router.register("POST", "/certs/:name/renew", async ({ params }) => {
    const name = params.name;
    if (!name) return { status: 400, body: { error: "usage", message: "name is required" } };
    clearRenewalBackoff(deps.certsDir, name);
    auditLog.append({ type: "cert.renew.requested", details: { name } });
    deps.onCertRenewRequested?.(name);
    return { status: 200, body: { name, requested: true } };
  });

  // -- framework document (T5.3, docs/internal/t5.3-decisions.md) -------------------
  // The framework doc lives in wanfw_state, authored only here -- never
  // wanfw_desired, which tier1 (not admin.sock) writes and the orchestrator
  // only ever reads (§12.5's tier1/orchestrator trust split). Validated at
  // write time with the exact same validators/migrations the file loader
  // would run, so a bad doc is rejected here with a clear message instead
  // of surfacing later as a reconcile-stage failure.
  router.register("GET", "/framework", async () => ({
    status: 200,
    body: { framework: store.getFrameworkDoc() ?? null },
  }));

  router.register("POST", "/framework", async ({ body }) => {
    if (body === undefined || body === null) {
      return { status: 400, body: { error: "usage", message: "a framework document body is required" } };
    }
    const { error } = validateEnvelope(body, "admin-socket:/framework");
    if (error) {
      return { status: 400, body: { error: "invalid", message: error.message } };
    }
    store.setFrameworkDoc(body);
    auditLog.append({ type: "framework.set", details: {} });
    deps.onFrameworkChange?.();
    return { status: 200, body: { set: true } };
  });

  // -- operator info (T5.5) -------------------------------------------------
  // Written once by `wanfwctl init` right after it prints its own "Next
  // steps" (DNS record, forward target, WAN IP) -- captured here purely so
  // tier1's setup page can mirror the *same* instructions read-only,
  // rather than the operator needing to have kept their terminal scrollback.
  router.register("GET", "/operator-info", async () => ({
    status: 200,
    body: { operatorInfo: store.getOperatorInfo() ?? null },
  }));

  router.register("POST", "/operator-info", async ({ body }) => {
    if (body === undefined || body === null) {
      return { status: 400, body: { error: "usage", message: "operator info body is required" } };
    }
    store.setOperatorInfo(body);
    auditLog.append({ type: "operator-info.set", details: {} });
    return { status: 200, body: { set: true } };
  });

  return router;
}
