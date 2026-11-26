import type { DesiredState, LoadedDocument } from "../desired-state/index.js";
import type { JsonValue } from "@wanfw/core-schemas";
import { deriveCertRequirements, type CertRequirements } from "../certs/requirements.js";
import { selectRouteCerts, type RouteCert, type StoredCertSummary } from "../certs/routing.js";
import { recordServiceError, type NamedStage, type ReconcileRunContext, type StageResult } from "./types.js";

/** RFC 1123 hostname: dot-separated labels of letters/digits/hyphens, no leading/trailing hyphen, at most 253 chars. */
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** Why a hostname can't be routed, or undefined if it can. Checked in core because one bad hostname makes the proxy reject the ENTIRE rendered config. */
export function hostnameProblem(hostname: unknown): string | undefined {
  if (typeof hostname !== "string" || hostname === "") return "has no expose.hostname";
  if (!HOSTNAME_RE.test(hostname)) return `hostname '${hostname}' is not a valid DNS name`;
  return undefined;
}

export interface PluginInvokeResult {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

/** Injected so PLAN can be unit-tested without a live pluginhost connection. */
export type PluginInvoker = (pluginId: string, task: string, input: unknown) => Promise<PluginInvokeResult>;

export interface PlanRouteEntry {
  serviceId: string;
  hostname: string;
  backendPort: number;
  backendProtocol: string;
}

export type { CertRequirements } from "../certs/requirements.js";

export interface CertPaths {
  certPath: string;
  keyPath: string;
}

export interface PlanGraph {
  networkPlan?: unknown;
  servicePlans: Record<string, unknown>;
  routes: PlanRouteEntry[];
  proxyRender?: unknown;
  /** Which certs the framework needs (per the cert mode) -- the renewal job issues these. */
  certRequirements: CertRequirements;
  /** The cert each route is actually served with right now. */
  routeCerts: RouteCert[];
}

/** The renewal job reads the latest requirements from here (PLAN updates it every run). */
export interface CertRequirementsHolder {
  current?: CertRequirements;
  /** Stored certs currently serving at least one route (never garbage-collected while true). */
  servedCertNames?: string[];
}

export interface PlanStageDeps {
  invokePlugin: PluginInvoker;
  /** Every stored cert's served generation (names, expiry, paths). Injected so PLAN stays unit-testable without a real cert volume. */
  listStoredCerts?: () => StoredCertSummary[];
  requirementsHolder?: CertRequirementsHolder;
  now?: () => Date;
}

/** The single combined SAN cert every route was served from before cert modes existed. It keeps serving (as a fallback) until per-mode replacements are issued, is never renewed, and is retired once nothing uses it. */
export const LEGACY_COMBINED_CERT_NAME = "wildcard";
/** @deprecated alias for LEGACY_COMBINED_CERT_NAME. */
export const WILDCARD_CERT_NAME = LEGACY_COMBINED_CERT_NAME;

/** A served cert with fewer days than this left degrades the framework (the renewal job should have replaced it by now). */
const ESCALATE_WITHIN_DAYS = 7;

function boundDeployPluginId(service: LoadedDocument): string | undefined {
  const deploy = service.spec.deploy as { plugin?: string } | undefined;
  return deploy?.plugin;
}

function serviceExpose(service: LoadedDocument): { hostname: string; backendPort: number; backendProtocol: string } {
  const expose = service.spec.expose as { hostname: string; backendPort: number; backendProtocol: string };
  return expose;
}

/**
 * PLAN stage (§7 PLAN, T3.5): for the framework, invokes the bound
 * network-provider's `network.plan` task; for each service, invokes its
 * deploy plugin's `deploy.plan` task; assembles the route set from every
 * service's expose block; invokes the bound proxy-engine's `proxy.render`
 * task with that route set; derives cert requirements (M2 short-circuits
 * to Caddy's internal CA -- real ACME derivation is T4.x, the seam is this
 * same `certRequirements` shape, unchanged).
 *
 * A missing/untrusted plugin for a *bound role* or a service's declared
 * deploy plugin is a stage failure (nothing can be planned without it); a
 * service naming a deploy plugin that isn't trusted fails the same way,
 * named precisely.
 */
export function buildPlanStage(deps: PlanStageDeps): NamedStage {
  return {
    name: "plan",
    run: async (ctx: ReconcileRunContext): Promise<StageResult> => {
      const desiredState = ctx.desiredState as DesiredState | undefined;
      if (!desiredState?.framework) {
        return { ok: true }; // pre-init state: nothing to plan yet
      }

      const roles = (desiredState.framework.spec.roles as Record<string, string> | undefined) ?? {};
      const graph: PlanGraph = {
        servicePlans: {},
        routes: [],
        certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] },
        routeCerts: [],
      };

      const networkProviderId = roles.networkProvider;
      if (networkProviderId) {
        // `parent`/`reservedCidr`/`gateway` ride alongside the ADR-1-typed
        // EndpointRequest fields for a macvlan provider (T5.2, extended by
        // the real-hardware fix that gave the exposure network's own
        // DockerNetworkSpec real IPAM data to work with): `EndpointRequest`
        // itself is deliberately provider-agnostic, so this is a
        // structural superset a bridge-type provider simply ignores,
        // sourced from framework.spec.network.macvlan -- core's own
        // schema, not a plugin-specific config anchor, since this is the
        // exact same field T5.1's core-stages.ts load-time ipam sync reads.
        const macvlan = (
          desiredState.framework.spec.network as { macvlan?: { parent?: string; reservedCidr?: string; gateway?: string } } | undefined
        )?.macvlan;
        const res = await deps.invokePlugin(networkProviderId, "network.plan", {
          purpose: "shared-proxy",
          ports: [443, 80],
          stableAddress: true,
          ...(macvlan?.parent ? { parent: macvlan.parent } : {}),
          ...(macvlan?.reservedCidr ? { reservedCidr: macvlan.reservedCidr } : {}),
          ...(macvlan?.gateway ? { gateway: macvlan.gateway } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            error: { stage: "plan", plugin: networkProviderId, message: res.error?.message ?? "network.plan failed" },
          };
        }
        graph.networkPlan = res.result;
      }

      // Per service, never fatal: a service whose plan fails is recorded in
      // ctx.serviceErrors and left out of servicePlans (so nothing
      // downstream deploys it), while the rest of the run proceeds.
      // Its route stays as long as its hostname is valid -- its existing
      // container (if any) keeps serving under the last good config.
      const hostnameOwners = new Map<string, string>();
      for (const service of [...desiredState.services.values()].sort((a, b) => a.id.localeCompare(b.id))) {
        const expose = serviceExpose(service);
        const problem =
          hostnameProblem(expose.hostname) ??
          (hostnameOwners.has(expose.hostname.toLowerCase())
            ? `hostname '${expose.hostname}' is already used by service '${hostnameOwners.get(expose.hostname.toLowerCase())}'`
            : undefined);
        if (problem) {
          recordServiceError(ctx, { serviceId: service.id, stage: "plan", message: problem });
          continue;
        }
        hostnameOwners.set(expose.hostname.toLowerCase(), service.id);
        graph.routes.push({
          serviceId: service.id,
          hostname: expose.hostname,
          backendPort: expose.backendPort,
          backendProtocol: expose.backendProtocol,
        });

        const pluginId = boundDeployPluginId(service);
        if (!pluginId) {
          recordServiceError(ctx, { serviceId: service.id, stage: "plan", message: "no deploy plugin bound" });
          continue;
        }
        const res = await deps.invokePlugin(pluginId, "deploy.plan", {
          service: service.spec as Record<string, JsonValue>,
          context: { serviceId: service.id },
        });
        if (!res.ok) {
          recordServiceError(ctx, {
            serviceId: service.id,
            stage: "plan",
            plugin: pluginId,
            message: res.error?.message ?? "deploy.plan failed",
          });
          continue;
        }
        graph.servicePlans[service.id] = res.result;
      }

      graph.routes.sort((a, b) => a.serviceId.localeCompare(b.serviceId));
      // Certs: what the cert mode requires, and what each route is served
      // with right now (preferred cert, else any valid covering cert, else
      // Caddy's internal CA). The renewal job issues from the requirements.
      const spec = desiredState.framework.spec as { domain?: string; certs?: { mode?: string } };
      graph.certRequirements = deriveCertRequirements(spec.domain, spec.certs?.mode, graph.routes);
      if (deps.requirementsHolder) deps.requirementsHolder.current = graph.certRequirements;
      const now = deps.now?.() ?? new Date();
      graph.routeCerts = selectRouteCerts(graph.routes, graph.certRequirements, deps.listStoredCerts?.() ?? [], now);
      if (deps.requirementsHolder) {
        deps.requirementsHolder.servedCertNames = [...new Set(graph.routeCerts.flatMap((r) => (r.certName ? [r.certName] : [])))];
      }
      flagCertDegradation(ctx, graph, roles.certIssuer, now);

      const proxyEngineId = roles.proxyEngine;
      if (proxyEngineId) {
        const tlsFor = new Map(graph.routeCerts.filter((r) => r.paths).map((r) => [r.serviceId, r.paths!]));
        // `cert` (the catch-all's cert, and what a pre-0.2.0 proxy-caddy
        // applies to every site): the wildcard if one is being served,
        // else the most recently expiring served cert.
        const catchAll = graph.routeCerts
          .filter((r) => r.paths)
          .sort((a, b) => Number(b.certName?.startsWith("wildcard.")) - Number(a.certName?.startsWith("wildcard.")) || Date.parse(b.notAfter!) - Date.parse(a.notAfter!))[0]?.paths;
        const res = await deps.invokePlugin(proxyEngineId, "proxy.render", {
          routes: graph.routes.map((r) => (tlsFor.has(r.serviceId) ? { ...r, tls: tlsFor.get(r.serviceId) } : r)),
          ...(catchAll ? { cert: catchAll } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            error: { stage: "plan", plugin: proxyEngineId, message: res.error?.message ?? "proxy.render failed" },
          };
        }
        graph.proxyRender = res.result;
      }

      ctx.planGraph = graph;
      return { ok: true };
    },
  };
}

/** Framework-level cert health: routes with no trusted cert, served certs about to expire, or nothing able to issue at all. */
function flagCertDegradation(ctx: ReconcileRunContext, graph: PlanGraph, certIssuerId: string | undefined, now: Date): void {
  const problems: string[] = [];
  if (graph.routes.length > 0 && !certIssuerId) problems.push("no cert issuer is bound, so no service can get a trusted certificate");
  const internal = graph.routeCerts.filter((r) => r.source === "internal").map((r) => r.hostname);
  if (certIssuerId && internal.length > 0) problems.push(`no trusted certificate yet for ${internal.join(", ")}`);
  const expiring = graph.routeCerts.filter((r) => r.notAfter && Date.parse(r.notAfter) - now.getTime() < ESCALATE_WITHIN_DAYS * 86_400_000);
  for (const r of expiring) problems.push(`the certificate serving ${r.hostname} (${r.certName}) expires ${r.notAfter}`);
  for (const u of graph.certRequirements.unissuable) problems.push(`no certificate can be issued for ${u.hostname}: ${u.reason}`);
  if (problems.length > 0) {
    ctx.degraded = true;
    ctx.degradedReason = { stage: "certs", message: problems.join("; ") };
  }
}
