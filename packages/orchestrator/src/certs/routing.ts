import { certCovers } from "./inspect.js";
import type { CertRequirements } from "./requirements.js";
import type { CertPaths } from "./store.js";

/** A cert as stored in wanfw_certs, as far as route selection cares. */
export interface StoredCertSummary {
  name: string;
  names: string[];
  /** The served generation's real expiry (recorded since certs.store validated certs), else storedAt + 90 days. */
  notAfter: string;
  paths: CertPaths;
}

export interface RouteCert {
  serviceId: string;
  hostname: string;
  /** The cert this route is MEANT to be served by (per the cert mode), if any can be issued. */
  preferred?: string;
  /** What it is actually served with right now. */
  source: "preferred" | "fallback" | "internal";
  certName?: string;
  paths?: CertPaths;
  notAfter?: string;
}

/**
 * Picks each route's cert: its preferred cert if that's stored, unexpired,
 * and covers the hostname; otherwise ANY stored, unexpired cert that covers
 * it (latest expiry first) -- which is what lets a mode switch, or the
 * upgrade from the old single combined cert, happen without an outage: the
 * old cert keeps serving each route until its replacement is issued; and
 * only otherwise Caddy's `tls internal`.
 */
export function selectRouteCerts(
  routes: Array<{ serviceId: string; hostname: string }>,
  requirements: CertRequirements,
  stored: StoredCertSummary[],
  now: Date = new Date(),
): RouteCert[] {
  const preferredFor = new Map<string, string>();
  for (const cert of requirements.certs) for (const id of cert.serviceIds) preferredFor.set(id, cert.certName);
  const live = stored.filter((c) => Date.parse(c.notAfter) > now.getTime());

  return routes.map((route) => {
    const preferred = preferredFor.get(route.serviceId);
    const covering = live.filter((c) => certCovers(c.names, route.hostname));
    const exact = covering.find((c) => c.name === preferred);
    const chosen = exact ?? [...covering].sort((a, b) => Date.parse(b.notAfter) - Date.parse(a.notAfter))[0];
    return {
      serviceId: route.serviceId,
      hostname: route.hostname,
      ...(preferred ? { preferred } : {}),
      source: exact ? "preferred" : chosen ? "fallback" : "internal",
      ...(chosen ? { certName: chosen.name, paths: chosen.paths, notAfter: chosen.notAfter } : {}),
    };
  });
}
