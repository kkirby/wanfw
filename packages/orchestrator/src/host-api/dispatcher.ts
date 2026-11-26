import { compilePluginStatusValidators, type PluginStatusDoc, type PluginStatusReport, type PluginType } from "@wanfw/core-schemas";
import type { StateStore } from "../state-store/store.js";
import { IpamExhaustedError } from "../state-store/store.js";
import type { Logger } from "../logger.js";
import { hasGrant, matchNamePrefix, matchZone, type DecodedGrant } from "./scope-matcher.js";
import { getSecret, putSecret } from "../secrets/store.js";
import { storeCert } from "../certs/store.js";
import { assertCertName, CertRejectedError, inspectCertificate } from "../certs/inspect.js";
import { readManifest } from "../dependency-resolution/resolve.js";
import type { FrameworkRolesHolder } from "../reconciler/core-stages.js";
import type { PluginInvoker } from "../reconciler/plan-stage.js";
import type { InFlightInvocations } from "../trust/in-flight.js";

export class CapabilityError extends Error {}

/**
 * Serializes async work per key: each call runs only after every earlier
 * call for the same key has settled (success or failure). Used to make the
 * DNS broker's `dns.apply` forwarding one-at-a-time per zone -- providers
 * like Namecheap only offer whole-zone replace (getHosts -> merge ->
 * setHosts), so two overlapping applies on one zone would each read the
 * same starting set and the second write would silently discard the
 * first's record.
 */
export function createKeyedMutex(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => undefined);
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
}

export interface HostApiCallParams {
  invocationId: string;
  pluginId: string;
  method: string;
  args?: unknown;
}

type HostApiHandler = (pluginId: string, args: unknown) => Promise<unknown>;

export interface HostApiDispatcherDeps {
  store: StateStore;
  log: Logger;
  secretsDir: string;
  certsDir: string;
  /** Where trusted bundles live, so `ipam.allocate/release` can read the calling plugin's own manifest to check it's a `network-provider` type (T5.1) -- "implicit for network-provider plugins" per the plan, a structural type check rather than a capability grant, mirroring `state.get/put`'s own no-grant-lookup baseline. */
  bundlesDir: string;
  /** Framework role bindings (§5.3), read live so the T4.3 DNS broker can find the bound dnsProvider without threading desired state through this module. */
  rolesHolder: FrameworkRolesHolder;
  /** Reused from T3.5's PLAN stage wiring -- the broker invokes the bound dns-provider plugin's `dns.apply` task through the exact same real pluginhost connection. */
  pluginInvoker: PluginInvoker;
  /** Triggers a reconcile after a cert is stored/rolled back, so EXECUTE's proxy reload picks up the new cert on the next pass (T4.5) -- same "mutation -> immediate re-trigger" pattern as T3.7's onApprovalChange. */
  onCertChange?: () => void;
  /** `net.probeNetwork` (T5.2, ADR-1): the real Docker-daemon-backed macvlan feasibility check, injected as a plain function (not the whole `DockerClient`) so this module stays decoupled from Docker specifics, same reasoning as every other host API dependency here. */
  probeNetwork?: (mode: "macvlan", parent: string) => Promise<{ ok: boolean; reason?: string }>;
  /** `status.report` persistence: a plain function (house style, see `probeNetwork`) that stores the orchestrator-stamped status doc at wanfw_status/plugins/<id>.json. */
  writePluginStatus?: (doc: PluginStatusDoc) => Promise<void>;
  /** When set, a host call is accepted only if its (invocationId, pluginId) is an invocation the orchestrator currently has in flight (see trust/in-flight.ts). main.ts always wires the real registry. */
  inFlight?: InFlightInvocations;
  /** Shared per-zone lock for whole-zone DNS writes (main.ts shares it with the challenge-record cleanup). */
  zoneLock?: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}

/**
 * Orchestrator-side dispatch for child-originated host API calls (§6.6).
 * On every call, the plugin's grants are loaded fresh from the store --
 * never trusted from the invocation job payload (invariant #8: "the grants
 * array in an invocation payload is informational only").
 *
 * v1 methods: `state.get/put/delete` (baseline, own plugin_kv namespace --
 * enforced structurally since plugin_kv is always keyed by pluginId, no
 * grant lookup needed), `log.emit` (always allowed), `secrets.get/put`
 * (powerful, capability-gated, T4.1), and `dns.setRecord/deleteRecord`
 * + `dns.query` (T4.3): the DNS broker. `dns.setRecord`/`deleteRecord` are
 * capability-gated by `dns.record.write` scoped to the target zone, and
 * **brokered**: the calling plugin (e.g. a cert-issuer) never talks to the
 * dns-provider plugin directly -- there is no such RPC path at all, only
 * this broker, which forwards to the framework's currently bound
 * `dnsProvider` role's `dns.apply` task (§6.6). `dns.query` performs no
 * resolution itself (the calling plugin resolves locally, in its own
 * process, since pluginhost -- unlike the orchestrator -- has real network
 * egress); this call is purely advisory, logging the plugin's own query
 * result for observability, never authoritative over anything.
 * `ipam.allocate/release` (T5.1, ADR-1) are gated structurally like
 * `state.*` -- "implicit for `network-provider` plugins" per the plan,
 * checked by reading the calling plugin's own trusted manifest `types`
 * rather than a capability grant, since address bookkeeping isn't a
 * powerful/dangerous action in the same sense secrets or DNS writes are.
 * `status.report` (the per-plugin-type status contract) is gated the same
 * structural way: a plugin may only report status as a type its own
 * trusted manifest declares, and the report must validate against that
 * type's schema from core-schemas; the stored doc's `pluginId` and
 * `receivedAt` are stamped here, never trusted from the report.
 */
export function buildHostApiDispatcher(deps: HostApiDispatcherDeps): (params: unknown) => Promise<unknown> {
  const { store, log, secretsDir, certsDir, bundlesDir, rolesHolder, pluginInvoker } = deps;
  const pluginStatusValidators = compilePluginStatusValidators();
  const withZoneLock = deps.zoneLock ?? createKeyedMutex();

  function decodedGrants(pluginId: string): DecodedGrant[] {
    return store.listGrants(pluginId).map((g) => ({ cap: g.cap, scope: JSON.parse(g.scope_json) as Record<string, unknown> }));
  }

  /** The most recently trusted (non-revoked) record for this plugin id's own declared manifest `types` -- `state.get/put`-style structural check, not a grant lookup. Undefined if the plugin isn't currently trusted at all (shouldn't happen for a live invocation, but not this function's job to assume). */
  async function callingPluginTypes(pluginId: string): Promise<string[]> {
    const trusted = store.listTrustRecords().filter((r) => r.plugin_id === pluginId);
    if (trusted.length === 0) return [];
    const manifest = await readManifest(bundlesDir, trusted[0]!.sha256);
    return manifest?.types ?? [];
  }

  async function brokerDnsApply(
    pluginId: string,
    action: "set" | "delete",
    args: { zone: string; record: { type: string; name: string; value: string; ttl?: number } },
  ): Promise<unknown> {
    const { zone, record } = args;
    const grants = decodedGrants(pluginId);
    if (!hasGrant(grants, "dns.record.write", (scope) => matchZone((scope.zones as string[]) ?? [], zone))) {
      throw new CapabilityError(`dns.${action === "set" ? "setRecord" : "deleteRecord"} denied: ${pluginId} has no dns.record.write grant covering zone '${zone}'`);
    }
    const dnsProviderId = rolesHolder.roles.dnsProvider;
    if (!dnsProviderId) {
      throw new CapabilityError("no dnsProvider role is currently bound in the framework document");
    }
    const result = await withZoneLock(zone.toLowerCase(), () => pluginInvoker(dnsProviderId, "dns.apply", { zone, action, record }));
    if (!result.ok) {
      throw new CapabilityError(`dns-provider '${dnsProviderId}' rejected the DNS change: ${result.error?.message ?? "unknown error"}`);
    }
    // Remember ACME challenge records until they're deleted, so an issuance
    // killed before its own cleanup can be cleaned up after.
    if (record.type.toUpperCase() === "TXT" && record.name.toLowerCase().startsWith("_acme-challenge")) {
      if (action === "set") store.recordChallengeSet({ zone, name: record.name, value: record.value, pluginId });
      else store.recordChallengeDeleted({ zone, name: record.name, value: record.value });
    }
    return result.result ?? {};
  }

  const handlers: Record<string, HostApiHandler> = {
    "state.get": async (pluginId, args) => {
      const { key } = args as { key: string };
      return { value: store.getPluginKv(pluginId, key) ?? null };
    },
    "state.put": async (pluginId, args) => {
      const { key, value } = args as { key: string; value: string };
      store.setPluginKv(pluginId, key, value);
      return {};
    },
    "state.delete": async (pluginId, args) => {
      const { key } = args as { key: string };
      store.deletePluginKv(pluginId, key);
      return {};
    },
    "log.emit": async (pluginId, args) => {
      const { level, msg, fields } = args as { level?: string; msg?: string; fields?: Record<string, unknown> };
      log.info(msg ?? "", { component: "plugin", pluginId, level: level ?? "info", ...fields });
      return {};
    },
    "secrets.get": async (pluginId, args) => {
      const { name } = args as { name: string };
      const grants = decodedGrants(pluginId);
      if (!hasGrant(grants, "secrets.read", (scope) => matchNamePrefix((scope.names as string[]) ?? [], name))) {
        throw new CapabilityError(`secrets.get denied: ${pluginId} has no secrets.read grant covering '${name}'`);
      }
      return { value: getSecret(secretsDir, name) ?? null };
    },
    "secrets.put": async (pluginId, args) => {
      const { name, value } = args as { name: string; value: string };
      const grants = decodedGrants(pluginId);
      if (!hasGrant(grants, "secrets.write", (scope) => matchNamePrefix((scope.names as string[]) ?? [], name))) {
        throw new CapabilityError(`secrets.put denied: ${pluginId} has no secrets.write grant covering '${name}'`);
      }
      putSecret(secretsDir, name, value);
      return {};
    },
    "dns.setRecord": async (pluginId, args) => brokerDnsApply(pluginId, "set", args as never),
    "dns.deleteRecord": async (pluginId, args) => brokerDnsApply(pluginId, "delete", args as never),
    "dns.query": async (pluginId, args) => {
      const { name, type, result } = args as { name: string; type: string; result: unknown };
      log.info(`dns.query (advisory, plugin-resolved): ${name} ${type}`, { component: "plugin", pluginId, result });
      return {};
    },
    "certs.store": async (pluginId, args) => {
      const { name, certPem, keyPem, meta } = args as { name: string; certPem: string; keyPem: string; meta?: Record<string, unknown> };
      const grants = decodedGrants(pluginId);
      if (!hasGrant(grants, "certs.store", () => true)) {
        throw new CapabilityError(`certs.store denied: ${pluginId} has no certs.store grant`);
      }
      // Validate at the boundary: safe name, parseable cert, key that
      // actually matches it -- and record the cert's REAL names and expiry.
      let inspected;
      try {
        assertCertName(name);
        inspected = inspectCertificate(certPem, keyPem);
      } catch (err) {
        if (err instanceof CertRejectedError) throw new CapabilityError(`certs.store refused: ${err.message}`);
        throw err;
      }
      const requestedNames = Array.isArray(meta?.names) ? meta!.names : undefined;
      const generation = storeCert(certsDir, name, certPem, keyPem, {
        ...(meta ?? {}),
        names: inspected.names,
        notBefore: inspected.notBefore,
        notAfter: inspected.notAfter,
        issuer: inspected.issuer,
        ...(requestedNames ? { requestedNames } : {}),
      });
      log.info("certificate stored", { component: "plugin", pluginId, name, generation, names: inspected.names, notAfter: inspected.notAfter });
      deps.onCertChange?.();
      return { generation };
    },
    "ipam.allocate": async (pluginId, args) => {
      const { rangeId, owner } = args as { rangeId: string; owner?: string };
      const types = await callingPluginTypes(pluginId);
      if (!types.includes("network-provider")) {
        throw new CapabilityError(`ipam.allocate denied: ${pluginId} is not a trusted network-provider plugin`);
      }
      try {
        const ip = store.allocateIp(rangeId, owner);
        log.info("ipam address allocated", { component: "plugin", pluginId, rangeId, owner, ip });
        return { ip };
      } catch (err) {
        if (err instanceof IpamExhaustedError) throw new CapabilityError(err.message);
        throw err;
      }
    },
    "ipam.release": async (pluginId, args) => {
      const { ip } = args as { ip: string };
      const types = await callingPluginTypes(pluginId);
      if (!types.includes("network-provider")) {
        throw new CapabilityError(`ipam.release denied: ${pluginId} is not a trusted network-provider plugin`);
      }
      store.releaseIp(ip);
      log.info("ipam address released", { component: "plugin", pluginId, ip });
      return {};
    },
    "status.report": async (pluginId, args) => {
      // Baseline, structural check like `ipam.*`: a plugin may only report
      // status as a type its own trusted manifest declares -- and the report
      // must match that type's schema (the per-plugin-type status contract).
      // `pluginId`/`receivedAt` are stamped here, never taken from the
      // report; the schemas' additionalProperties:false rejects smuggling.
      const { status } = (args ?? {}) as { status?: PluginStatusReport };
      const reportedType = status && typeof status === "object" ? status.type : undefined;
      const types = await callingPluginTypes(pluginId);
      if (!reportedType || !types.includes(reportedType)) {
        throw new CapabilityError(`status.report denied: ${pluginId} is not a trusted '${reportedType ?? "unknown"}' plugin`);
      }
      const validate = pluginStatusValidators[reportedType as PluginType];
      if (!validate(status)) {
        const detail = (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
        throw new CapabilityError(`status.report rejected: invalid ${reportedType} status shape: ${detail}`);
      }
      await deps.writePluginStatus?.({ pluginId, receivedAt: new Date().toISOString(), status });
      return {};
    },
    "net.probeNetwork": async (pluginId, args) => {
      const { mode, parent } = args as { mode: "macvlan"; parent: string };
      const types = await callingPluginTypes(pluginId);
      if (!types.includes("network-provider")) {
        throw new CapabilityError(`net.probeNetwork denied: ${pluginId} is not a trusted network-provider plugin`);
      }
      if (!deps.probeNetwork) {
        return { ok: false, reason: "network probing is unavailable in this environment" };
      }
      return deps.probeNetwork(mode, parent);
    },
  };

  return async (params: unknown): Promise<unknown> => {
    const { invocationId, pluginId, method, args } = params as HostApiCallParams;
    if (deps.inFlight && !deps.inFlight.matches(invocationId, pluginId)) {
      throw new CapabilityError(`host call refused: no in-flight invocation ${String(invocationId)} for plugin ${String(pluginId)}`);
    }
    const handler = handlers[method];
    if (!handler) {
      throw new CapabilityError(`unknown host API method: ${method}`);
    }
    return handler(pluginId, args);
  };
}
