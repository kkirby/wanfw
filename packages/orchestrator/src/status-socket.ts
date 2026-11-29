import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { JsonUdsRouter } from "./uds-server.js";
import type { HeartbeatState } from "./heartbeat.js";
import type { StateStore } from "./state-store/store.js";
import { listStagedBundles } from "./trust/index.js";
import { validateDraftDocument, type ComposedSchema } from "./composed-schema/index.js";
import type { GateSnapshotHolder } from "./reconciler/index.js";
import { listSecrets } from "./secrets/store.js";
import { clearRenewalBackoff, listCerts } from "./certs/store.js";
import { listPluginStatuses, readPluginStatus } from "./status/plugin-status.js";
import { WILDCARD_CERT_NAME } from "./reconciler/plan-stage.js";
import type { AuditLog } from "./audit-log.js";
import type { DockerClient } from "./execute/docker-client.js";
import { updateErrorResponse, type PluginConnectionHolder, type UpdateControl } from "./admin-socket.js";
import { runDoctorChecks } from "./doctor.js";
import { readExposureStatus } from "./execute/exposure.js";
import type { ReconcileOutcome } from "./reconciler/types.js";

/**
 * Status socket (§2.2): read-only, pure validation, and a few nudge-class
 * triggers (`POST /nudge` and `POST /certs/:name/force-retry` -- the latter
 * clears cert-renewal retry bookkeeping and triggers a reconcile, and
 * performs no other mutation; see docs/internal/t6-decisions.md for why that stays
 * within invariant #4's spirit). The image-update pair is the same class:
 * `POST /updates/:id/check` asks the registry now, and
 * `POST /updates/:id/apply` installs only the update the checker already
 * found for the image name the service is configured (and, if it needs
 * host access, approved) with -- never a version that was rolled back,
 * never a different image. No other route may mutate state. This
 * fixed route set is the enforcement surface for invariant #4 -- the
 * allowlist test in status-socket.test.ts must stay green forever; do not
 * add routes here without updating that test's intent.
 *
 * Plugin trust/grant reads live here too (not only on admin.sock): tier1
 * has zero network path to admin.sock (container-private, no shared
 * volume), but T2.10 requires the plugins page to show installed/trusted
 * plugins and pending-trust items. These are pure reads of the same
 * StateStore/staging dir the admin socket already reads from.
 */
export const STATUS_SOCKET_ROUTE_ALLOWLIST: ReadonlyArray<{ method: string; path: string }> = [
  { method: "GET", path: "/status" },
  { method: "GET", path: "/status/services" },
  { method: "GET", path: "/status/services/:id" },
  { method: "GET", path: "/status/plugins" },
  { method: "GET", path: "/status/plugins/:id" },
  { method: "GET", path: "/status/exposure" },
  { method: "GET", path: "/status/runs" },
  { method: "GET", path: "/schema" },
  { method: "GET", path: "/approvals/pending" },
  { method: "POST", path: "/validate" },
  { method: "POST", path: "/nudge" },
  { method: "GET", path: "/plugins" },
  { method: "GET", path: "/plugins/:id" },
  { method: "GET", path: "/plans" },
  { method: "GET", path: "/plans/:id" },
  { method: "GET", path: "/secrets" },
  { method: "GET", path: "/certs" },
  { method: "POST", path: "/certs/:name/force-retry" },
  { method: "GET", path: "/framework" },
  { method: "GET", path: "/operator-info" },
  { method: "GET", path: "/audit" },
  { method: "GET", path: "/doctor" },
  { method: "GET", path: "/containers/:name/logs" },
  { method: "GET", path: "/containers/:name/stats" },
  { method: "GET", path: "/status/updates" },
  { method: "POST", path: "/updates/:id/check" },
  { method: "POST", path: "/updates/:id/apply" },
];

/** How long POST /updates/:id/apply waits for the outcome before answering 202 (download continues). */
const APPLY_ANSWER_WITHIN_MS = 3_000;

export interface NudgeState {
  nudgedAt: string | null;
  count: number;
}

export interface StatusSocketDeps {
  heartbeat: HeartbeatState;
  nudge: NudgeState;
  store: StateStore;
  stagingDir: string;
}

export function buildStatusSocketRouter(
  heartbeat: HeartbeatState,
  nudge: NudgeState,
  extra?: {
    store: StateStore;
    stagingDir: string;
    statusDir?: string;
    secretsDir?: string;
    certsDir?: string;
    gateSnapshotHolder?: GateSnapshotHolder;
    auditLog?: AuditLog;
    pluginConnectionHolder?: PluginConnectionHolder;
    docker?: DockerClient;
    dockerSocketPath?: string;
    probeNetwork?: (mode: "macvlan", parent: string) => Promise<{ ok: boolean; reason?: string }>;
    onNudge?: () => void;
    /** The reconcile engine's most recent run outcomes, newest first. */
    recentRuns?: (limit: number) => ReconcileOutcome[];
    /** Fired after POST /certs/:name/force-retry clears the renewal backoff -- main.ts wires this to its own reconcile-trigger source, same pattern as onNudge. */
    onCertForceRetry?: () => void;
    /** The image updater: read its status, check now, install a found update. */
    updates?: Pick<UpdateControl, "snapshot" | "check" | "apply">;
  },
): JsonUdsRouter {
  const router = new JsonUdsRouter();

  router.register("GET", "/status/updates", async () => {
    if (!extra?.updates) return { status: 503, body: { error: "unavailable", message: "image updater not wired" } };
    return { status: 200, body: extra.updates.snapshot() };
  });

  router.register("POST", "/updates/:id/check", async ({ params }) => {
    if (!extra?.updates) return { status: 503, body: { error: "unavailable", message: "image updater not wired" } };
    const id = params.id!;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return { status: 400, body: { error: "usage", message: "not a service id" } };
    try {
      const [service] = await extra.updates.check(id);
      return { status: 200, body: { service } };
    } catch (err) {
      return updateErrorResponse(err);
    }
  });

  router.register("POST", "/updates/:id/apply", async ({ params }) => {
    if (!extra?.updates) return { status: 503, body: { error: "unavailable", message: "image updater not wired" } };
    const id = params.id!;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return { status: 400, body: { error: "usage", message: "not a service id" } };
    // A download can take minutes; the web UI shouldn't hang on it. Answer
    // with the outcome if it's quick (up to date, refused, already
    // downloaded), else 202 and let it finish in the background -- the
    // updates status shows "downloading", then "updating" or the failure.
    const outcome = extra.updates.apply(id, "tier1");
    const quick = await Promise.race([
      outcome.then((value) => ({ value }), (error: unknown) => ({ error })),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), APPLY_ANSWER_WITHIN_MS).unref()),
    ]);
    if (quick === null) {
      outcome.catch(() => undefined); // recorded in the service's update status
      return { status: 202, body: { serviceId: id, result: "started", detail: "downloading the new image; the service page shows progress" } };
    }
    if ("error" in quick) return updateErrorResponse(quick.error);
    return { status: 200, body: quick.value };
  });

  router.register("GET", "/status", async () => ({
    status: 200,
    body: heartbeat.current,
  }));

  // Where the proxy is actually reachable (OBSERVE's exposure.json): the
  // address to forward the router to, read-only like every GET here.
  router.register("GET", "/status/exposure", async () => {
    if (!extra?.statusDir) return { status: 404, body: { error: "not_found", message: "no exposure status yet" } };
    const exposure = await readExposureStatus(extra.statusDir);
    return exposure
      ? { status: 200, body: exposure }
      : { status: 404, body: { error: "not_found", message: "no exposure status yet -- the first reconcile hasn't reached the proxy" } };
  });

  // Recent reconcile runs (newest first): phase, triggers, timings, failing
  // services, and -- for runs that reached EXECUTE -- the journaled steps,
  // so "what did wanfw just do?" has an answer without reading logs.
  router.register("GET", "/status/runs", async ({ req }) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 10));
    const runs = (extra?.recentRuns?.(limit) ?? []).map((run) => ({
      ...run,
      steps: run.executedPlanId && extra?.store
        ? extra.store
            .listJournal(run.executedPlanId)
            .slice(0, 200)
            .map((row) => ({ step: row.step, ts: row.ts, result: safeJson(row.result) }))
        : [],
    }));
    return { status: 200, body: { runs } };
  });

  router.register("GET", "/status/services", async () => {
    if (!extra?.statusDir) return { status: 200, body: { services: [] } };
    try {
      const files = await readdir(join(extra.statusDir, "services"));
      const services = await Promise.all(
        files
          .filter((f) => f.endsWith(".json"))
          .map(async (f) => JSON.parse(await readFile(join(extra.statusDir!, "services", f), "utf8"))),
      );
      return { status: 200, body: { services } };
    } catch {
      return { status: 200, body: { services: [] } };
    }
  });

  router.register("GET", "/status/services/:id", async ({ params }) => {
    if (!extra?.statusDir) {
      return { status: 404, body: { error: "not_found", message: `no service '${params.id}'` } };
    }
    try {
      const raw = await readFile(join(extra.statusDir, "services", `${params.id}.json`), "utf8");
      return { status: 200, body: JSON.parse(raw) };
    } catch {
      return { status: 404, body: { error: "not_found", message: `no service '${params.id}'` } };
    }
  });

  // Per-plugin-type status contract docs (status.report host API) -- same
  // read-the-status-dir pattern as /status/services just above.
  router.register("GET", "/status/plugins", async () => {
    if (!extra?.statusDir) return { status: 200, body: { plugins: [] } };
    return { status: 200, body: { plugins: await listPluginStatuses(extra.statusDir) } };
  });

  router.register("GET", "/status/plugins/:id", async ({ params }) => {
    if (!extra?.statusDir) {
      return { status: 404, body: { error: "not_found", message: `no plugin status for '${params.id}'` } };
    }
    const doc = await readPluginStatus(extra.statusDir, params.id!);
    if (!doc) {
      return { status: 404, body: { error: "not_found", message: `no plugin status for '${params.id}'` } };
    }
    return { status: 200, body: doc };
  });

  router.register("GET", "/schema", async () => {
    if (!extra?.statusDir) {
      return { status: 404, body: { error: "not_implemented", message: "composed schema publishing lands in T3.2" } };
    }
    try {
      const raw = await readFile(join(extra.statusDir, "schema.json"), "utf8");
      return { status: 200, body: JSON.parse(raw) };
    } catch {
      return { status: 404, body: { error: "not_found", message: "no composed schema published yet" } };
    }
  });

  router.register("GET", "/approvals/pending", async () => {
    const services = extra?.gateSnapshotHolder?.services;
    if (!services) return { status: 200, body: { pending: [] } };
    const pending = [...services.values()].filter((s) => !s.approved);
    return { status: 200, body: { pending } };
  });

  router.register("POST", "/validate", async ({ body }) => {
    if (!extra?.statusDir) {
      return { status: 501, body: { error: "not_implemented", message: "validate lands in T3.2" } };
    }
    let composed: ComposedSchema;
    try {
      const raw = await readFile(join(extra.statusDir, "schema.json"), "utf8");
      composed = JSON.parse(raw) as ComposedSchema;
    } catch {
      return { status: 503, body: { error: "schema_unavailable", message: "no composed schema published yet" } };
    }
    const result = validateDraftDocument(composed, body);
    return { status: 200, body: result };
  });

  router.register("POST", "/nudge", async () => {
    nudge.nudgedAt = new Date().toISOString();
    nudge.count += 1;
    extra?.onNudge?.();
    return { status: 202, body: { acknowledged: true } };
  });

  router.register("GET", "/plugins", async ({ req }) => {
    if (!extra) return { status: 200, body: { trusted: [] } };
    const url = new URL(req.url ?? "/", "http://unix");
    if (url.searchParams.get("pending") === "true") {
      const staged = await listStagedBundles(extra.stagingDir);
      return { status: 200, body: { staged } };
    }
    return { status: 200, body: { trusted: extra.store.listTrustRecords() } };
  });

  router.register("GET", "/plugins/:id", async ({ params }) => {
    if (!extra) return { status: 404, body: { error: "not_found" } };
    const trusted = extra.store.listTrustRecords().filter((r) => r.plugin_id === params.id);
    if (trusted.length === 0) {
      return { status: 404, body: { error: "not_found", message: `no trusted plugin ${params.id}` } };
    }
    const grants = extra.store.listGrants(params.id!);
    return { status: 200, body: { trusted, grants } };
  });

  router.register("GET", "/plans", async ({ req }) => {
    const services = extra?.gateSnapshotHolder?.services;
    if (!services) return { status: 200, body: { plans: [] } };
    const url = new URL(req.url ?? "/", "http://unix");
    const all = [...services.values()];
    const plans = url.searchParams.get("pending") === "true" ? all.filter((s) => !s.approved) : all;
    return { status: 200, body: { plans } };
  });

  router.register("GET", "/plans/:id", async ({ params }) => {
    const services = extra?.gateSnapshotHolder?.services;
    const plan = services?.get(params.id!);
    if (!plan) return { status: 404, body: { error: "not_found", message: `no gated plan for service ${params.id}` } };
    return { status: 200, body: plan };
  });

  // Same tier1-has-no-path-to-admin.sock mirror pattern as /plugins and
  // /plans: names + lastRotated only, never values (§12.4) -- this is a
  // pure read of the same secrets dir the admin socket's set/unset routes
  // already write to.
  router.register("GET", "/secrets", async () => {
    if (!extra?.secretsDir) return { status: 200, body: { secrets: [] } };
    return { status: 200, body: { secrets: listSecrets(extra.secretsDir) } };
  });

  // Pure read of the same cert volume the admin socket's store/rollback routes write to.
  router.register("GET", "/certs", async () => {
    if (!extra?.certsDir) return { status: 200, body: { certs: [] } };
    return { status: 200, body: { certs: listCerts(extra.certsDir) } };
  });

  // Nudge-class trigger, the socket's second deliberate POST (see the file
  // docblock and docs/internal/t6-decisions.md): clears the named cert's renewal
  // retry bookkeeping so the next reconcile attempts immediately, then
  // triggers that reconcile. Only known cert names (or the wildcard name,
  // which covers "issuance has always failed and no cert dir exists yet")
  // are accepted -- never writes state for arbitrary names.
  router.register("POST", "/certs/:name/force-retry", async ({ params }) => {
    if (!extra?.certsDir) return { status: 503, body: { error: "unavailable", message: "cert store not wired" } };
    const name = params.name!;
    const known = listCerts(extra.certsDir).some((c) => c.name === name) || name === WILDCARD_CERT_NAME;
    if (!known) {
      return { status: 404, body: { error: "not_found", message: `no cert '${name}'` } };
    }
    clearRenewalBackoff(extra.certsDir, name);
    extra.auditLog?.append({ type: "cert.force-retry", details: { name } });
    extra.onCertForceRetry?.();
    return { status: 202, body: { acknowledged: true, cert: name } };
  });

  // Read-only mirror of the admin socket's framework doc (T5.3,
  // docs/internal/t5.3-decisions.md) -- tier1's setup page and dashboard need to
  // read it (operator instructions, domain, roles), but tier1 has no path
  // to admin.sock and must never be able to author it.
  router.register("GET", "/framework", async () => {
    if (!extra) return { status: 200, body: { framework: null } };
    return { status: 200, body: { framework: extra.store.getFrameworkDoc() ?? null } };
  });

  // Read-only mirror of the wizard's own operator instructions (T5.5) --
  // same reasoning as the /framework mirror just above.
  router.register("GET", "/operator-info", async () => {
    if (!extra) return { status: 200, body: { operatorInfo: null } };
    return { status: 200, body: { operatorInfo: extra.store.getOperatorInfo() ?? null } };
  });

  // Read-only mirror of the admin socket's own /audit (entries only --
  // deliberately no /audit/verify mirror here: chain verification stays
  // admin.sock-only). A compromised tier1 already sees desired-state,
  // service statuses, trust records, and cert/secret metadata through this
  // same socket; this adds operational history (who trusted what, when a
  // cert rolled back, invocation outcomes) to that same read-only surface
  // -- never a secret value, never a mutation path, same as every other
  // route in this file.
  router.register("GET", "/audit", async () => {
    if (!extra?.auditLog) return { status: 200, body: { entries: [] } };
    return { status: 200, body: { entries: extra.auditLog.readAll() } };
  });

  // Read-only mirror of the admin socket's own /doctor (T5.4) -- pure
  // reads/probes (Docker socket existence, container state, a throwaway
  // macvlan network create/delete), no mutation, so unlike /audit this
  // needs no separate security sign-off: an operator gets the same
  // diagnostics through the web UI they'd otherwise need shell access for.
  router.register("GET", "/doctor", async () => {
    if (!extra?.store) return { status: 200, body: { checks: [] } };
    const connection = extra.pluginConnectionHolder?.connection;
    const checks = await runDoctorChecks({
      ...(extra?.certsDir ? { listCerts: () => listCerts(extra.certsDir!) } : {}),
      dockerSocketPath: extra.dockerSocketPath,
      store: extra.store,
      docker: extra.docker,
      probeNetwork: extra.probeNetwork,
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
    });
    return { status: 200, body: { checks } };
  });

  // Read-only container observability (docs/internal/t6-decisions.md decision 3):
  // names resolve through findManagedContainerByName's wanfw.managed=true
  // label filter, so unmanaged bystanders are structurally invisible -- an
  // arbitrary name 404s and no code path hands it to the Docker API.
  router.register("GET", "/containers/:name/logs", async ({ params, req }) => {
    if (!extra?.docker) return { status: 503, body: { error: "unavailable", message: "docker not wired" } };
    const info = await extra.docker.findManagedContainerByName(params.name!);
    if (!info) return { status: 404, body: { error: "not_found", message: `no managed container '${params.name}'` } };
    const url = new URL(req.url ?? "/", "http://unix");
    const requestedTail = Number(url.searchParams.get("tail") ?? "200");
    const tail = Number.isFinite(requestedTail) ? Math.min(Math.max(Math.trunc(requestedTail), 1), 1000) : 200;
    const logs = await extra.docker.containerLogs(info.id, tail);
    return { status: 200, body: { name: params.name, tail, logs } };
  });

  router.register("GET", "/containers/:name/stats", async ({ params }) => {
    if (!extra?.docker) return { status: 503, body: { error: "unavailable", message: "docker not wired" } };
    const info = await extra.docker.findManagedContainerByName(params.name!);
    if (!info) return { status: 404, body: { error: "not_found", message: `no managed container '${params.name}'` } };
    const stats = await extra.docker.containerStats(info.id);
    return { status: 200, body: { name: params.name, state: info.state, stats } };
  });

  return router;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
