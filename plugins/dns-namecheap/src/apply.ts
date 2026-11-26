import { getZone, setHosts, registrableZone, NamecheapApiError, type DnsHost, type FetchFn, type NamecheapConfig } from "./namecheap-client.js";

export interface DnsApplyInput {
  zone: string; // e.g. "example.tld" -- the caller's base domain; not necessarily the exact registered Namecheap domain, see registrableZone()
  action: "set" | "delete";
  record: { type: string; name: string; value: string; ttl?: number };
}

export type DnsApplyOutput = Record<string, never>;

/**
 * Callers (cert-letsencrypt-dns01's `txtRecordNameFor`) hand us the
 * ABSOLUTE record name (e.g. "_acme-challenge.kavita.home.example.com"),
 * matching the ADR-1 host-API contract's own docs ("the registrable DNS
 * zone" is a separate concept from the record name). Namecheap's `Name`
 * host-record field, however, is always relative to the SLD.TLD it's
 * managing -- multi-label relative values ARE supported (Namecheap
 * creates the full nested subdomain from a dotted Name, e.g.
 * "_acme-challenge.kavita.home" under domain "example.com" correctly
 * produces "_acme-challenge.kavita.home.example.com"), so stripping just
 * the registrable-zone suffix (not the full requested `zone`, which may
 * itself be a non-registrable subdomain) preserves the rest of the
 * label chain intact.
 */
function relativeToZone(name: string, zone: string): string {
  const lower = name.toLowerCase();
  const zoneLower = zone.toLowerCase();
  if (lower === zoneLower) return "@";
  const suffix = `.${zoneLower}`;
  return lower.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

/** Full identity of a record, for the "nothing else changed" safety check. */
function identity(h: DnsHost): string {
  return JSON.stringify([h.type.toUpperCase(), h.name.toLowerCase(), h.address, h.ttl, h.mxPref ?? null]);
}

/**
 * Which existing records the request targets. TXT records are matched on
 * VALUE as well as name: several TXT values can legitimately coexist on one
 * name (SPF next to a verification token; two in-flight ACME challenges on
 * one `_acme-challenge` name), so a set must add alongside them and a
 * delete must remove only the value it was asked to remove. Every other
 * type keeps the original upsert-by-(type, name) semantics (one A/CNAME per
 * name). A TXT delete with an empty value removes every TXT on that name.
 */
function targets(input: DnsApplyInput, relativeName: string): (h: DnsHost) => boolean {
  const type = input.record.type.toUpperCase();
  const name = relativeName.toLowerCase();
  const sameName = (h: DnsHost) => h.type.toUpperCase() === type && h.name.toLowerCase() === name;
  if (type === "TXT" && (input.action === "set" || input.record.value !== "")) {
    return (h) => sameName(h) && h.address === input.record.value;
  }
  return sameName;
}

/**
 * dns.apply (§6.1, brokered by the orchestrator per T4.3 -- this plugin
 * never talks to another plugin directly, only to Namecheap's API). Since
 * `setHosts` replaces the whole record set, this is a full getHosts ->
 * merge -> setHosts round trip. A request that wouldn't change anything
 * (setting an identical record, deleting one that isn't there) skips the
 * write entirely, and before any write the merged set is checked to differ
 * from what Namecheap returned ONLY in the targeted record -- so a future
 * bug in the merge can fail a cert issuance but can never delete an
 * operator's mail or redirect records.
 */
export async function applyDnsRecord(fetchFn: FetchFn, config: NamecheapConfig, input: DnsApplyInput): Promise<DnsApplyOutput> {
  const zone = registrableZone(input.zone);
  const relativeName = relativeToZone(input.record.name, zone);
  const { hosts: existing, emailType } = await getZone(fetchFn, config, zone);
  const isTarget = targets(input, relativeName);

  const kept = existing.filter((h) => !isTarget(h));
  const desired: DnsHost = {
    type: input.record.type,
    name: relativeName,
    address: input.record.value,
    ttl: String(input.record.ttl ?? 300),
  };
  const next = input.action === "delete" ? kept : [...kept, desired];

  const unchanged =
    input.action === "delete"
      ? kept.length === existing.length
      : existing.filter(isTarget).length === 1 && identity({ ...existing.find(isTarget)!, mxPref: undefined }) === identity(desired);
  if (unchanged) return {};

  assertOnlyTargetChanged(existing, next, isTarget);
  await setHosts(fetchFn, config, zone, next, { emailType });
  return {};
}

function assertOnlyTargetChanged(existing: DnsHost[], next: DnsHost[], isTarget: (h: DnsHost) => boolean): void {
  const nextIds = new Set(next.map(identity));
  const lost = existing.filter((h) => !isTarget(h) && !nextIds.has(identity(h)));
  if (lost.length > 0) {
    throw new NamecheapApiError(
      `refusing to write the zone: the change would also remove ${lost.length} unrelated record(s) (${lost
        .map((h) => `${h.type} ${h.name}`)
        .join(", ")})`,
    );
  }
}

export interface DnsVerifyOutput {
  /** The Namecheap domain the records live in (e.g. example.com for home.example.com). */
  zone: string;
  records: number;
  /** A records as full names (`@` -> the zone), so a caller can check e.g. `*.home.example.com`. */
  aRecords: Array<{ name: string; address: string }>;
}

/**
 * `dns.verify`: read-only. Proves the credentials work, this host's IP is on
 * the Namecheap API allowlist, and the domain is in the account -- the three
 * things that otherwise only surface minutes into the first cert order.
 */
export async function verifyZone(fetchFn: FetchFn, config: NamecheapConfig, domain: string): Promise<DnsVerifyOutput> {
  const zone = registrableZone(domain);
  const { hosts } = await getZone(fetchFn, config, zone);
  return {
    zone,
    records: hosts.length,
    aRecords: hosts.filter((h) => h.type.toUpperCase() === "A").map((h) => ({ name: h.name === "@" ? zone : `${h.name}.${zone}`, address: h.address })),
  };
}
