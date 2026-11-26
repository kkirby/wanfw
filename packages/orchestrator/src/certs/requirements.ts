/**
 * Which certificates the framework needs, derived purely from the cert mode,
 * the base domain, and the routed hostnames -- shared by PLAN (to pick a
 * cert per route) and the renewal job (to decide what to issue).
 *
 * Two operator-chosen modes (framework.spec.certs.mode):
 * - "per-service" (default): one cert per service hostname, `svc-<id>`.
 *   Issuance, renewal and failures are isolated per service; every hostname
 *   is published in Certificate Transparency logs.
 * - "wildcard": one `*.<domain>` cert, `wildcard.<domain>`, for every
 *   single-label host under the domain -- adding a service needs no new
 *   cert, and hostnames stay out of CT logs. Hosts a wildcard can't cover
 *   (the apex, multi-label names like a.b.<domain>) get their own `svc-<id>`
 *   cert, so every ACME order has exactly one name (no two TXT values on
 *   one `_acme-challenge` name).
 */

export type CertMode = "per-service" | "wildcard";
export const DEFAULT_CERT_MODE: CertMode = "per-service";

export interface CertRequirement {
  certName: string;
  names: string[];
  /** Services whose route this cert is meant to serve. */
  serviceIds: string[];
  /** The registrable-ish zone the DNS-01 challenge is published under (the framework's base domain). */
  zone: string;
  kind: "service" | "wildcard";
}

export interface CertRequirements {
  mode: CertMode;
  /** Whether the operator chose the mode explicitly (doctor nudges when not). */
  modeChosen: boolean;
  certs: CertRequirement[];
  /** Routes no cert can be issued for (e.g. a hostname outside the base domain). */
  unissuable: Array<{ serviceId: string; hostname: string; reason: string }>;
}

export function serviceCertName(serviceId: string): string {
  return `svc-${serviceId}`;
}

export function wildcardCertName(domain: string): string {
  return `wildcard.${domain.toLowerCase()}`;
}

export function deriveCertRequirements(
  domain: string | undefined,
  mode: string | undefined,
  routes: Array<{ serviceId: string; hostname: string }>,
): CertRequirements {
  const effectiveMode: CertMode = mode === "wildcard" || mode === "per-service" ? mode : DEFAULT_CERT_MODE;
  const result: CertRequirements = { mode: effectiveMode, modeChosen: mode === "wildcard" || mode === "per-service", certs: [], unissuable: [] };
  const zone = domain?.toLowerCase();
  const wildcardServices: string[] = [];

  for (const route of [...routes].sort((a, b) => a.serviceId.localeCompare(b.serviceId))) {
    const host = route.hostname.toLowerCase();
    if (!zone) {
      result.unissuable.push({ serviceId: route.serviceId, hostname: route.hostname, reason: "no base domain is configured" });
      continue;
    }
    if (host !== zone && !host.endsWith(`.${zone}`)) {
      result.unissuable.push({ serviceId: route.serviceId, hostname: route.hostname, reason: `outside the base domain ${zone}` });
      continue;
    }
    const singleLabelUnderZone = host !== zone && !host.slice(0, -(zone.length + 1)).includes(".");
    if (effectiveMode === "wildcard" && singleLabelUnderZone) {
      wildcardServices.push(route.serviceId);
      continue;
    }
    result.certs.push({ certName: serviceCertName(route.serviceId), names: [host], serviceIds: [route.serviceId], zone, kind: "service" });
  }

  if (zone && wildcardServices.length > 0) {
    result.certs.unshift({ certName: wildcardCertName(zone), names: [`*.${zone}`], serviceIds: wildcardServices, zone, kind: "wildcard" });
  }
  return result;
}
