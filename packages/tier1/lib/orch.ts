import "server-only";
import { request } from "node:http";

// Never import this module from client components: it is server-side only
// (server components, server actions, route handlers), and it never touches
// the plugin socket (invariant #3 -- tier1 has no path to orch-plugin.sock).
const STATUS_SOCKET_PATH = process.env.WANFW_STATUS_SOCKET_PATH ?? "/run/wanfw/orch-status.sock";

export interface OrchRequestResult {
  status: number;
  body: unknown;
}

export function orchRequest(method: string, path: string, body?: unknown): Promise<OrchRequestResult> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath: STATUS_SOCKET_PATH,
        path,
        method,
        timeout: 5_000,
        headers: payload
          ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : undefined });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("orch-status.sock request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function getFrameworkStatus(): Promise<OrchRequestResult> {
  return orchRequest("GET", "/status");
}

export interface TrustRecord {
  plugin_id: string;
  version: string;
  sha256: string;
  granted_caps_json: string;
  created_at: string;
  revoked_at: string | null;
}

export interface StagedBundleManifest {
  id: string;
  version: string;
  capabilities: Array<{ cap: string; scope: Record<string, unknown>; reason: string }>;
}

export interface StagedBundle {
  dirName: string;
  bundleDir: string;
  sha256: string;
  manifest?: StagedBundleManifest;
  manifestErrors?: string[];
}

export interface GrantRecord {
  id: number;
  plugin_id: string;
  cap: string;
  scope_json: string;
  created_at: string;
  revoked_at: string | null;
}

export async function listTrustedPlugins(): Promise<TrustRecord[]> {
  const res = await orchRequest("GET", "/plugins");
  return (res.body as { trusted: TrustRecord[] }).trusted;
}

export async function listPendingPlugins(): Promise<StagedBundle[]> {
  const res = await orchRequest("GET", "/plugins?pending=true");
  return (res.body as { staged: StagedBundle[] }).staged;
}

export async function getTrustedPlugin(
  id: string,
): Promise<{ trusted: TrustRecord[]; grants: GrantRecord[] } | undefined> {
  const res = await orchRequest("GET", `/plugins/${encodeURIComponent(id)}`);
  if (res.status !== 200) return undefined;
  return res.body as { trusted: TrustRecord[]; grants: GrantRecord[] };
}

export interface ComposedSchema {
  envelope: unknown;
  framework: unknown;
  service: unknown;
  pluginConfigSchemas: Record<string, unknown>;
  boundDeployPluginId?: string;
}

/** The composed schema (§5.5) T3.13's form renderer walks -- published by the orchestrator after every plugin-set change. */
export async function getComposedSchema(): Promise<ComposedSchema | undefined> {
  const res = await orchRequest("GET", "/schema");
  if (res.status !== 200) return undefined;
  return res.body as ComposedSchema;
}

export interface ServiceStatusDoc {
  serviceId: string;
  phase: "pending" | "reconciling" | "live" | "degraded" | "pending-approval" | "error";
  endpoints: string[];
  certNotAfter: string | null;
  containerName?: string;
  lastError?: { stage: string; plugin?: string; message: string };
  needsPersist?: { toVersion: number };
}

export async function listServiceStatuses(): Promise<ServiceStatusDoc[]> {
  const res = await orchRequest("GET", "/status/services");
  return ((res.body as { services: ServiceStatusDoc[] } | undefined)?.services) ?? [];
}

export async function getServiceStatus(id: string): Promise<ServiceStatusDoc | undefined> {
  const res = await orchRequest("GET", `/status/services/${encodeURIComponent(id)}`);
  if (res.status !== 200) return undefined;
  return res.body as ServiceStatusDoc;
}

export interface GatedPlan {
  serviceId: string;
  tier: "baseline" | "powerful";
  projectionHash: string;
  humanRendering: string;
  approved: boolean;
}

/** Pending/approved powerful plans (GATE, T3.7) -- read-only here; approval is CLI-only (ADR-6), never a tier1 button. */
export async function listGatedPlans(): Promise<GatedPlan[]> {
  const res = await orchRequest("GET", "/plans");
  return ((res.body as { plans: GatedPlan[] } | undefined)?.plans) ?? [];
}

export interface SecretListEntry {
  name: string;
  lastRotated: string;
}

/** Names + lastRotated only (§12.4) -- values never traverse tier1 at all; set/unset is CLI-only, same no-mutation-button pattern as approvals (ADR-6). */
export async function listSecrets(): Promise<SecretListEntry[]> {
  const res = await orchRequest("GET", "/secrets");
  return ((res.body as { secrets: SecretListEntry[] } | undefined)?.secrets) ?? [];
}

export interface CertMeta {
  names: string[];
  storedAt: string;
  [key: string]: unknown;
}

export interface RenewalState {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  consecutiveFailures: number;
  lastError?: { code: string; message: string };
  nextAttemptAt?: string;
}

export interface CertListEntry {
  name: string;
  currentGeneration: number;
  generations: number[];
  meta?: CertMeta;
  renewal: RenewalState;
}

/** Stored cert generations + renewal bookkeeping (§6.6, §9, T4.5/T4.6) -- rollback is CLI-only (ADR-6), same no-mutation-button pattern as approvals/secrets. */
export async function listCerts(): Promise<CertListEntry[]> {
  const res = await orchRequest("GET", "/certs");
  return ((res.body as { certs: CertListEntry[] } | undefined)?.certs) ?? [];
}

export interface FrameworkDoc {
  domain: string;
  deploymentMode: "subdomain" | "port";
  acmeEmail: string;
  roles: {
    networkProvider: string;
    proxyEngine: string;
    certIssuer?: string;
    dnsProvider?: string;
  };
  strictApprovals?: "powerful" | "all";
  network?: {
    lanInterface: string;
    macvlan?: { parent: string; reservedCidr: string; gateway: string };
  };
}

/** Read-only mirror of the framework document `wanfwctl init`/the setup wizard writes (§5.3) -- tier1 has no path to admin.sock and must never be able to author it, only display it. */
export async function getFramework(): Promise<FrameworkDoc | undefined> {
  const res = await orchRequest("GET", "/framework");
  // The stored document is the full envelope ({schemaVersion, kind, metadata, spec}),
  // matching wanfwctl's own `framework set`/`framework show` shape -- FrameworkDoc
  // here is just `spec`, so it has to be unwrapped, not cast straight through
  // (the previous `as` was a type-level lie: `framework.roles` was always
  // undefined at runtime, since the real field is `framework.spec.roles`).
  const stored = (res.body as { framework: { spec: FrameworkDoc } | null } | undefined)?.framework;
  return stored?.spec ?? undefined;
}

export interface AuditEntry {
  seq: number;
  ts: string;
  type: string;
  details: Record<string, unknown>;
  prevHash: string;
  hash: string;
  checkpointSig?: string;
}

/** Read-only mirror of the admin socket's own /audit (entries only -- chain verification stays admin.sock/wanfwctl-only). Never carries secret values, same as every other read this module exposes. */
export async function listAuditEntries(): Promise<AuditEntry[]> {
  const res = await orchRequest("GET", "/audit");
  return ((res.body as { entries: AuditEntry[] } | undefined)?.entries) ?? [];
}

/** Hand-duplicated (house rule: tier1 never imports orchestrator/core-schemas) mirror of core-schemas' PluginStatusDoc -- the per-plugin-type status contract. Rendered defensively: every per-type field is optional-chained. */
export interface PluginStatusDoc {
  pluginId: string;
  receivedAt: string;
  status: {
    type: "cert-issuer" | "dns-provider" | "deploy" | "network-provider" | "proxy-engine";
    phase: "idle" | "working" | "ok" | "error";
    message?: string;
    lastError?: { code: string; message: string };
    certName?: string;
    currentStep?: string;
    attemptStartedAt?: string;
    lastOperation?: { action: "set" | "delete"; zone: string; recordName: string };
    lastPlanServiceId?: string;
    mode?: "bridge" | "macvlan";
    lastReloadOk?: boolean;
  };
}

/** Latest status.report doc per trusted plugin (GET /status/plugins) -- same read-only mirror pattern as every other read here. */
export async function listPluginStatuses(): Promise<PluginStatusDoc[]> {
  const res = await orchRequest("GET", "/status/plugins");
  return ((res.body as { plugins: PluginStatusDoc[] } | undefined)?.plugins) ?? [];
}

export interface ContainerStats {
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
}

/** Last `tail` log lines of a managed container -- 404s for anything not labeled wanfw.managed=true (docs/t6-decisions.md decision 3). */
export async function getContainerLogs(name: string, tail = 200): Promise<OrchRequestResult> {
  return orchRequest("GET", `/containers/${encodeURIComponent(name)}/logs?tail=${tail}`);
}

export async function getContainerStats(name: string): Promise<OrchRequestResult> {
  return orchRequest("GET", `/containers/${encodeURIComponent(name)}/stats`);
}

/** Nudge-class trigger (docs/t6-decisions.md decision 1): clears the cert's renewal backoff and fires a reconcile. The one deliberate non-GET besides /nudge this module ever sends. */
export async function forceRetryCert(name: string): Promise<OrchRequestResult> {
  return orchRequest("POST", `/certs/${encodeURIComponent(name)}/force-retry`);
}

export type DoctorStatus = "pass" | "fail" | "warn" | "info" | "skip";

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  message: string;
}

/** Read-only mirror of the admin socket's own /doctor (T5.4) -- same checks `wanfwctl doctor` runs (Docker socket, proxy container, macvlan probe, WAN IP/DNS match, DNS provider credentials), pure reads/probes with no mutation, so a web operator gets these without needing shell access. */
export async function runDoctorChecks(): Promise<DoctorCheck[]> {
  const res = await orchRequest("GET", "/doctor");
  return ((res.body as { checks: DoctorCheck[] } | undefined)?.checks) ?? [];
}

export interface OperatorInfo {
  domain: string;
  wanIp: string | null;
  networkProvider: string;
  instructions: string[];
  generatedAt: string;
}

/** `wanfwctl init`'s own DNS-record/port-forward instructions (T5.5) -- read-only here, written only by the wizard via admin.sock. */
export async function getOperatorInfo(): Promise<OperatorInfo | undefined> {
  const res = await orchRequest("GET", "/operator-info");
  const info = (res.body as { operatorInfo: OperatorInfo | null } | undefined)?.operatorInfo;
  return info ?? undefined;
}
