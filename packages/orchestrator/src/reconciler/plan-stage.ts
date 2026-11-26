import type { DesiredState, LoadedDocument } from "../desired-state/index.js";
import type { JsonValue } from "@wanfw/core-schemas";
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

export interface CertRequirements {
  /** M2 short-circuit (§7 PLAN note): real ACME derivation lands in T4.x; until then every name is served from Caddy's internal CA. */
  mode: "internal-ca";
  names: string[];
}

export interface CertPaths {
  certPath: string;
  keyPath: string;
}

export interface PlanGraph {
  networkPlan?: unknown;
  servicePlans: Record<string, unknown>;
  routes: PlanRouteEntry[];
  proxyRender?: unknown;
  certRequirements: CertRequirements;
}

export interface PlanStageDeps {
  invokePlugin: PluginInvoker;
  /** Reads the current generation's cert/key paths for a stored cert name, or undefined if none has ever been stored (T4.5). Injected (rather than importing certs/store.js directly) so PLAN stays unit-testable without a real cert volume. */
  lookupCertPaths?: (name: string) => CertPaths | undefined;
}

/** Convention (T4.5): every route is served from one framework-wide cert stored under this name -- cert-letsencrypt-dns01 issues a single SAN cert covering every exposed hostname, matching graph.certRequirements.names. */
export const WILDCARD_CERT_NAME = "wildcard";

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
        certRequirements: { mode: "internal-ca", names: [] },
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
        graph.certRequirements.names.push(expose.hostname);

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
      graph.certRequirements.names = [...new Set(graph.certRequirements.names)].sort();

      const proxyEngineId = roles.proxyEngine;
      if (proxyEngineId) {
        const cert = deps.lookupCertPaths?.(WILDCARD_CERT_NAME);
        const res = await deps.invokePlugin(proxyEngineId, "proxy.render", { routes: graph.routes, cert });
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
