/**
 * Minimal Namecheap XML API client (§6.1, §9 Namecheap specifics). Namecheap's
 * `domains.dns.setHosts` replaces the *entire* host record set for a domain
 * in one call -- there is no incremental add/remove endpoint -- so applying
 * a single record change is always: getHosts -> merge in memory -> setHosts
 * with the full merged list.
 *
 * That makes this client's parser load-bearing for every record the
 * operator has, not just the ones wanfw manages: any record getHosts
 * returns but this parser fails to read is a record the following setHosts
 * silently DELETES. So parsing is attribute-aware (quoted values may
 * contain `/` and `>`; the original `[^/>]*` tag regex skipped every DKIM
 * key and URL-redirect record), entities are decoded (so they aren't
 * double-encoded on the way back), every per-record and per-domain field
 * setHosts accepts is round-tripped (MXPref, EmailType -- omitting them
 * resets mail settings), and `getZone` refuses outright if the number of
 * records it parsed doesn't match the number of `<host>` tags in the raw
 * response. Failing a cert issuance is recoverable; deleting someone's
 * mail records is not.
 */

export interface NamecheapConfig {
  apiUser: string;
  apiKey: string;
  username: string;
  clientIp: string;
  baseUrl?: string; // overridable for tests / sandbox API
}

export interface DnsHost {
  type: string; // "A" | "TXT" | "CNAME" | "MX" | "URL" | ...
  name: string; // subdomain part only, e.g. "_acme-challenge", "@" for apex
  address: string;
  ttl: string;
  /** Namecheap reports an MX preference on every host (it only *means* something for MX records); round-tripped verbatim so setHosts never resets it to the API's default of 10. */
  mxPref?: string;
}

export interface DnsZone {
  hosts: DnsHost[];
  /** The domain's mail setting (`MX`, `MXE`, `FWD`, `OX`, `GMAIL`, ...) as getHosts reported it. Sent back unchanged on every setHosts, since Namecheap treats an omitted EmailType as a change to the domain's mail configuration. */
  emailType?: string;
}

export class NamecheapApiError extends Error {
  constructor(
    message: string,
    public readonly errorNumber?: string,
  ) {
    super(message);
  }
}

/** Error numbers Namecheap returns for IP-allowlist/auth problems (§9's "add this host's WAN IP" case). */
const IP_ALLOWLIST_ERROR_NUMBERS = new Set(["1011150", "1010900"]);

function splitZone(zone: string): { sld: string; tld: string } {
  const parts = zone.split(".");
  if (parts.length < 2) throw new Error(`invalid zone '${zone}': expected at least 'sld.tld'`);
  return { sld: parts.slice(0, -1).join("."), tld: parts[parts.length - 1]! };
}

/**
 * Namecheap's DNS API only ever operates at the registered SLD.TLD level --
 * it has no concept of a delegated subdomain managed as its own zone. A
 * `zone` with more than two labels (e.g. "home.example.com", a common
 * "put the whole homelab under one subdomain of the domain I actually
 * registered" pattern) has to be reduced to the last two labels
 * ("example.com") before it's usable as an SLD/TLD pair -- passing the
 * full value through `splitZone` unchanged instead produces a bogus SLD
 * like "home.example" that Namecheap rejects with "Domain name not
 * found", found live against a real deployment.
 *
 * This is a plain last-two-labels heuristic, not a public-suffix-list
 * lookup, so it's wrong for compound TLDs (e.g. "example.co.uk" would
 * incorrectly reduce to "co.uk") -- a known, documented limitation. A
 * wrong guess fails loud, as a real Namecheap API error, rather than
 * silently touching the wrong domain.
 */
export function registrableZone(zone: string): string {
  const parts = zone.split(".");
  return parts.length <= 2 ? zone : parts.slice(-2).join(".");
}

/** Decodes the five predefined XML entities plus numeric character references. `&amp;` last, so `&amp;lt;` decodes to the literal text `&lt;`, not `<`. */
export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Parses an XML start tag's attribute list. Quoted values may contain anything except their own quote character -- including `/` and `>`, which is exactly what the original tag regex got wrong. */
function parseAttributes(attrText: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrRe = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrText))) {
    attrs.set(m[1]!.toLowerCase(), decodeXmlEntities(m[2] ?? m[3] ?? ""));
  }
  return attrs;
}

/** A start tag whose attribute values are matched as whole quoted strings, so a `/` or `>` inside a value can't end the tag early. */
function startTagRe(tagName: string): RegExp {
  return new RegExp(`<${tagName}\\b((?:\\s+[\\w:.-]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*)\\s*\\/?>`, "gi");
}

function extractErrors(xml: string): Array<{ number?: string; message: string }> {
  const errors: Array<{ number?: string; message: string }> = [];
  const errorBlockMatch = xml.match(/<Errors>([\s\S]*?)<\/Errors>/);
  if (!errorBlockMatch) return errors;
  const errorTagRe = /<Error(?:\s+Number="([^"]*)")?[^>]*>([\s\S]*?)<\/Error>/g;
  let m: RegExpExecArray | null;
  while ((m = errorTagRe.exec(errorBlockMatch[1]!))) {
    errors.push({ number: m[1], message: decodeXmlEntities(m[2]!.trim()) });
  }
  return errors;
}

function checkErrors(xml: string): void {
  const errors = extractErrors(xml);
  if (errors.length === 0) {
    if (/<ApiResponse\b[^>]*\bStatus="ERROR"/i.test(xml)) {
      throw new NamecheapApiError("Namecheap API returned Status=\"ERROR\" without an error message");
    }
    return;
  }
  const messages = errors.map((e) => e.message).join("; ");
  const isAllowlistIssue = errors.some((e) => e.number && IP_ALLOWLIST_ERROR_NUMBERS.has(e.number));
  if (isAllowlistIssue) {
    throw new NamecheapApiError(
      `Namecheap API refused the request -- add this host's WAN IP to the Namecheap API allowlist (https://ap.www.namecheap.com/settings/tools/apiaccess/). Underlying error: ${messages}`,
      errors[0]?.number,
    );
  }
  throw new NamecheapApiError(`Namecheap API error: ${messages}`, errors[0]?.number);
}

/**
 * Parses a getHosts response. Throws -- rather than returning a partial
 * list -- if any `<host>` tag in the raw response couldn't be parsed,
 * because the caller is about to write the returned list back as the
 * zone's complete record set.
 */
export function parseZone(xml: string): DnsZone {
  const resultTag = startTagRe("DomainDNSGetHostsResult").exec(xml);
  if (!resultTag) {
    throw new NamecheapApiError("unexpected Namecheap getHosts response: no <DomainDNSGetHostsResult> element");
  }
  const emailType = parseAttributes(resultTag[1] ?? "").get("emailtype") || undefined;

  const hosts: DnsHost[] = [];
  const hostRe = startTagRe("host");
  let m: RegExpExecArray | null;
  while ((m = hostRe.exec(xml))) {
    const attrs = parseAttributes(m[1] ?? "");
    const type = attrs.get("type") ?? "";
    const name = attrs.get("name") ?? "";
    if (!type || !name) continue; // counted as unparsed below
    hosts.push({
      type,
      name,
      address: attrs.get("address") ?? "",
      ttl: attrs.get("ttl") || "1800",
      ...(attrs.has("mxpref") ? { mxPref: attrs.get("mxpref") } : {}),
    });
  }

  const rawHostTagCount = (xml.match(/<host[\s/>]/gi) ?? []).length;
  if (hosts.length !== rawHostTagCount) {
    throw new NamecheapApiError(
      `refusing to modify the zone: parsed ${hosts.length} of ${rawHostTagCount} DNS records from Namecheap's response, ` +
        "and writing back a partial list would delete the rest",
    );
  }
  return { hosts, ...(emailType ? { emailType } : {}) };
}

export interface FetchInit {
  method?: "GET" | "POST";
  body?: string;
  headers?: Record<string, string>;
}

export type FetchFn = (url: string, init?: FetchInit) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

function baseParams(config: NamecheapConfig): URLSearchParams {
  return new URLSearchParams({
    ApiUser: config.apiUser,
    ApiKey: config.apiKey,
    UserName: config.username,
    ClientIp: config.clientIp,
  });
}

function endpoint(config: NamecheapConfig): string {
  return config.baseUrl ?? "https://api.namecheap.com/xml.response";
}

/** `namecheap.domains.dns.getHosts` -- every current host record for the zone, plus the domain's mail setting. */
export async function getZone(fetchFn: FetchFn, config: NamecheapConfig, zone: string): Promise<DnsZone> {
  const { sld, tld } = splitZone(zone);
  const params = baseParams(config);
  params.set("Command", "namecheap.domains.dns.getHosts");
  params.set("SLD", sld);
  params.set("TLD", tld);
  const res = await fetchFn(`${endpoint(config)}?${params.toString()}`);
  const text = await res.text();
  checkErrors(text);
  if (!res.ok) throw new NamecheapApiError(`Namecheap getHosts failed with HTTP ${res.status}`);
  return parseZone(text);
}

/** Convenience wrapper: just the host records. */
export async function getHosts(fetchFn: FetchFn, config: NamecheapConfig, zone: string): Promise<DnsHost[]> {
  return (await getZone(fetchFn, config, zone)).hosts;
}

/**
 * `namecheap.domains.dns.setHosts` -- replaces the ENTIRE host record set
 * with `hosts`. Sent as a form-encoded POST (Namecheap's recommendation for
 * setHosts: a zone with many records overflows a GET URL), with every
 * round-tripped field -- MXPref per record, EmailType for the domain --
 * included so nothing about the zone changes except what the caller meant
 * to change.
 */
export async function setHosts(
  fetchFn: FetchFn,
  config: NamecheapConfig,
  zone: string,
  hosts: DnsHost[],
  options: { emailType?: string } = {},
): Promise<void> {
  const { sld, tld } = splitZone(zone);
  const params = baseParams(config);
  params.set("Command", "namecheap.domains.dns.setHosts");
  params.set("SLD", sld);
  params.set("TLD", tld);
  if (options.emailType) params.set("EmailType", options.emailType);
  hosts.forEach((h, i) => {
    const n = i + 1;
    params.set(`HostName${n}`, h.name);
    params.set(`RecordType${n}`, h.type);
    params.set(`Address${n}`, h.address);
    params.set(`TTL${n}`, h.ttl);
    if (h.mxPref !== undefined) params.set(`MXPref${n}`, h.mxPref);
  });
  const res = await fetchFn(endpoint(config), {
    method: "POST",
    body: params.toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const text = await res.text();
  checkErrors(text);
  if (!res.ok) throw new NamecheapApiError(`Namecheap setHosts failed with HTTP ${res.status}`);
  const result = startTagRe("DomainDNSSetHostsResult").exec(text);
  if (!result || parseAttributes(result[1] ?? "").get("issuccess")?.toLowerCase() !== "true") {
    throw new NamecheapApiError("Namecheap setHosts did not report IsSuccess=\"true\"");
  }
}

export { splitZone };
