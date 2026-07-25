import type { ValidateFunction } from "ajv";
import { createAjv } from "./validators.js";
import type { PluginType } from "./manifest.js";
import certIssuerStatusSchema from "./schemas/plugin-status/cert-issuer.schema.json" with { type: "json" };
import dnsProviderStatusSchema from "./schemas/plugin-status/dns-provider.schema.json" with { type: "json" };
import deployStatusSchema from "./schemas/plugin-status/deploy.schema.json" with { type: "json" };
import networkProviderStatusSchema from "./schemas/plugin-status/network-provider.schema.json" with { type: "json" };
import proxyEngineStatusSchema from "./schemas/plugin-status/proxy-engine.schema.json" with { type: "json" };

/**
 * Per-plugin-type status contract (status.report host API). Every plugin of a
 * given type reports the same typed shape, so any UI or automation reading
 * wanfw_status/plugins/<id>.json can rely on the fields without knowing which
 * concrete plugin is bound. The plugin reports only what it knows; the
 * orchestrator stamps `pluginId` and `receivedAt` itself and never trusts
 * either from the report (same posture as invariant #8 for grants).
 */
export type PluginStatusPhase = "idle" | "working" | "ok" | "error";

export interface PluginStatusError {
  code: string;
  message: string;
}

interface PluginStatusBase {
  phase: PluginStatusPhase;
  message?: string;
  lastError?: PluginStatusError;
}

export type CertIssuerStep =
  | "account"
  | "order"
  | "authorization"
  | "dns-publish"
  | "dns-propagation"
  | "challenge"
  | "finalize"
  | "download"
  | "store";

export interface CertIssuerStatus extends PluginStatusBase {
  type: "cert-issuer";
  certName?: string;
  currentStep?: CertIssuerStep;
  attemptStartedAt?: string;
}

export interface DnsProviderStatus extends PluginStatusBase {
  type: "dns-provider";
  lastOperation?: { action: "set" | "delete"; zone: string; recordName: string };
}

export interface DeployStatus extends PluginStatusBase {
  type: "deploy";
  lastPlanServiceId?: string;
}

export interface NetworkProviderStatus extends PluginStatusBase {
  type: "network-provider";
  mode?: "bridge" | "macvlan";
}

export interface ProxyEngineStatus extends PluginStatusBase {
  type: "proxy-engine";
  lastReloadOk?: boolean;
}

export type PluginStatusReport =
  | CertIssuerStatus
  | DnsProviderStatus
  | DeployStatus
  | NetworkProviderStatus
  | ProxyEngineStatus;

/** Orchestrator-stamped stored/served document (wanfw_status/plugins/<id>.json). */
export interface PluginStatusDoc {
  pluginId: string;
  receivedAt: string;
  status: PluginStatusReport;
}

/**
 * Deliberately a parallel registry, not part of CORE_SCHEMAS: these validate
 * host-API payloads rather than desired-state documents, and are compiled
 * separately the same way manifest.schema.json is.
 */
export const PLUGIN_STATUS_SCHEMAS: Record<PluginType, object> = {
  "cert-issuer": certIssuerStatusSchema,
  "dns-provider": dnsProviderStatusSchema,
  deploy: deployStatusSchema,
  "network-provider": networkProviderStatusSchema,
  "proxy-engine": proxyEngineStatusSchema,
};

export function compilePluginStatusValidators(): Record<PluginType, ValidateFunction<PluginStatusReport>> {
  const ajv = createAjv();
  const compile = (type: PluginType) => ajv.compile<PluginStatusReport>(PLUGIN_STATUS_SCHEMAS[type]);
  return {
    "cert-issuer": compile("cert-issuer"),
    "dns-provider": compile("dns-provider"),
    deploy: compile("deploy"),
    "network-provider": compile("network-provider"),
    "proxy-engine": compile("proxy-engine"),
  };
}
