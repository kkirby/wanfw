import { describe, expect, it } from "vitest";
import {
  PACKAGE_NAME,
  applyDnsRecord,
  verifyZone,
  getHosts,
  setHosts,
  NamecheapApiError,
  splitZone,
  registrableZone,
  type FetchFn,
  type NamecheapConfig,
} from "./index.js";

const config: NamecheapConfig = { apiUser: "u", apiKey: "k", username: "u", clientIp: "1.2.3.4" };

function xmlWithHosts(
  hosts: Array<{ type: string; name: string; address: string; ttl?: string; mxPref?: string }>,
  options: { emailType?: string } = {},
): string {
  // `address` is inserted verbatim, so a test can hand it pre-escaped XML (e.g. `&quot;`) exactly as Namecheap sends it.
  const hostTags = hosts
    .map(
      (h, i) =>
        `<host HostId="${i + 1}" Name="${h.name}" Type="${h.type}" Address="${h.address}"${h.mxPref ? ` MXPref="${h.mxPref}"` : ""} TTL="${h.ttl ?? "1800"}" AssociatedAppTitle="" FriendlyName="" IsActive="true" IsDDNSEnabled="false" />`,
    )
    .join("");
  const emailType = options.emailType ? ` EmailType="${options.emailType}"` : "";
  return `<?xml version="1.0"?><ApiResponse Status="OK"><CommandResponse><DomainDNSGetHostsResult Domain="example.tld"${emailType} IsUsingOurDNS="true">${hostTags}</DomainDNSGetHostsResult></CommandResponse></ApiResponse>`;
}

function xmlOk(): string {
  return `<?xml version="1.0"?><ApiResponse Status="OK"><CommandResponse><DomainDNSSetHostsResult IsSuccess="true" /></CommandResponse></ApiResponse>`;
}

function xmlError(number: string, message: string): string {
  return `<?xml version="1.0"?><ApiResponse Status="ERROR"><Errors><Error Number="${number}">${message}</Error></Errors></ApiResponse>`;
}

/**
 * `calls` holds each request as `url` (GET) or `url?body` (POST), so a
 * test can assert on parameters regardless of which transport carried
 * them; `methods` holds the HTTP method of each call.
 */
function fakeFetch(responses: string[]): { fetchFn: FetchFn; calls: string[]; methods: string[] } {
  const calls: string[] = [];
  const methods: string[] = [];
  let i = 0;
  const fetchFn: FetchFn = async (url, init) => {
    calls.push(init?.body ? `${url}?${init.body}` : url);
    methods.push(init?.method ?? "GET");
    const text = responses[i++] ?? responses[responses.length - 1]!;
    return { ok: true, status: 200, text: async () => text };
  };
  return { fetchFn, calls, methods };
}

/** The setHosts request's parameters, decoded. */
function setHostsParams(call: string): URLSearchParams {
  return new URLSearchParams(call.slice(call.indexOf("?") + 1));
}

describe("dns-namecheap plugin (§6.1, §9)", () => {
  it("exports a package name", () => {
    expect(PACKAGE_NAME).toBe("dns-namecheap");
  });

  describe("splitZone", () => {
    it("splits a zone into SLD and TLD", () => {
      expect(splitZone("example.tld")).toEqual({ sld: "example", tld: "tld" });
    });

    it("keeps a hyphenated SLD together, splitting only at the last dot", () => {
      expect(splitZone("my-example.tld")).toEqual({ sld: "my-example", tld: "tld" });
    });
  });

  describe("registrableZone", () => {
    it("leaves a plain two-label domain unchanged", () => {
      expect(registrableZone("example.tld")).toBe("example.tld");
    });

    it("reduces a subdomain-based base domain to its last two labels -- 'home.example.com' is not itself registered, 'example.com' is", () => {
      expect(registrableZone("home.example.com")).toBe("example.com");
    });

    it("reduces even deeper nesting the same way", () => {
      expect(registrableZone("kavita.lab.home.example.com")).toBe("example.com");
    });
  });

  describe("getHosts / setHosts", () => {
    it("getHosts parses every host record out of a real-shaped response", async () => {
      const { fetchFn } = fakeFetch([xmlWithHosts([{ type: "TXT", name: "_acme-challenge", address: "abc123" }])]);
      const hosts = await getHosts(fetchFn, config, "example.tld");
      expect(hosts).toEqual([{ type: "TXT", name: "_acme-challenge", address: "abc123", ttl: "1800" }]);
    });

    it("setHosts sends every record as indexed HostName/RecordType/Address/TTL params, as a POST", async () => {
      const { fetchFn, calls, methods } = fakeFetch([xmlOk()]);
      await setHosts(fetchFn, config, "example.tld", [{ type: "A", name: "@", address: "1.1.1.1", ttl: "300" }]);
      expect(methods[0]).toBe("POST");
      expect(calls[0]).toContain("HostName1=%40");
      expect(calls[0]).toContain("RecordType1=A");
      expect(calls[0]).toContain("Address1=1.1.1.1");
      expect(calls[0]).toContain("Command=namecheap.domains.dns.setHosts");
    });

    it("throws NamecheapApiError with the raw message for a generic API error", async () => {
      const { fetchFn } = fakeFetch([xmlError("1234567", "Something went wrong")]);
      await expect(getHosts(fetchFn, config, "example.tld")).rejects.toThrow(NamecheapApiError);
      await expect(getHosts(fetchFn, config, "example.tld")).rejects.toThrow(/Something went wrong/);
    });

    it("surfaces the exact 'add this host's WAN IP to the Namecheap API allowlist' message for an IP-allowlist error code (§9's own requirement)", async () => {
      const { fetchFn } = fakeFetch([xmlError("1011150", "IP is not whitelisted")]);
      await expect(getHosts(fetchFn, config, "example.tld")).rejects.toThrow(/allowlist/i);
    });
  });

  describe("applyDnsRecord (dns.apply task, brokered per T4.3)", () => {
    it("action 'set' does a getHosts -> merge -> setHosts round trip, upserting by (type, name)", async () => {
      const { fetchFn, calls } = fakeFetch([xmlWithHosts([{ type: "A", name: "@", address: "1.1.1.1" }]), xmlOk()]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge", value: "challenge-token", ttl: 300 },
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("getHosts");
      expect(calls[1]).toContain("setHosts");
      // both the pre-existing A record and the new TXT record must be present -- setHosts replaces everything, so losing the A record would be a real outage.
      expect(calls[1]).toContain("RecordType1=A");
      expect(calls[1]).toContain("RecordType2=TXT");
      expect(calls[1]).toContain("Address2=challenge-token");
    });

    it("action 'set' on an existing non-TXT (type, name) pair replaces it in place rather than duplicating", async () => {
      const { fetchFn, calls } = fakeFetch([xmlWithHosts([{ type: "A", name: "@", address: "1.1.1.1" }]), xmlOk()]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "A", name: "@", value: "2.2.2.2" },
      });
      const params = setHostsParams(calls[1]!);
      expect(params.get("Address1")).toBe("2.2.2.2");
      expect(params.has("Address2")).toBe(false);
    });

    it("action 'set' of a TXT value ADDS alongside other TXT values on the same name (SPF next to a verification token; two in-flight ACME challenges)", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([{ type: "TXT", name: "_acme-challenge", address: "other-token" }]),
        xmlOk(),
      ]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge", value: "new-token" },
      });
      const params = setHostsParams(calls[1]!);
      expect([params.get("Address1"), params.get("Address2")].sort()).toEqual(["new-token", "other-token"]);
    });

    it("action 'delete' of a TXT value removes only that value, never a sibling TXT on the same name", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([
          { type: "TXT", name: "_acme-challenge", address: "keep-me" },
          { type: "TXT", name: "_acme-challenge", address: "delete-me" },
        ]),
        xmlOk(),
      ]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "delete",
        record: { type: "TXT", name: "_acme-challenge", value: "delete-me" },
      });
      const params = setHostsParams(calls[1]!);
      expect(params.get("Address1")).toBe("keep-me");
      expect(params.has("Address2")).toBe(false);
    });

    it("setting a record that already exists identically does not write the zone at all", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([{ type: "TXT", name: "_acme-challenge", address: "token", ttl: "60", mxPref: "10" }]),
        xmlOk(),
      ]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge", value: "token", ttl: 60 },
      });
      expect(calls).toHaveLength(1);
    });

    it("action 'delete' removes the matching record and leaves everything else untouched", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([
          { type: "A", name: "@", address: "1.1.1.1" },
          { type: "TXT", name: "_acme-challenge", address: "some-token" },
        ]),
        xmlOk(),
      ]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "delete",
        record: { type: "TXT", name: "_acme-challenge", value: "some-token" },
      });
      const setHostsCall = calls[1]!;
      expect(setHostsCall).toContain("RecordType1=A");
      expect(setHostsCall).not.toContain("some-token");
    });

    it("action 'delete' on a record that never existed is a harmless no-op (idempotent cleanup, per T4.4's always-attempt-cleanup requirement)", async () => {
      const { fetchFn, calls } = fakeFetch([xmlWithHosts([{ type: "A", name: "@", address: "1.1.1.1" }]), xmlOk()]);
      await expect(
        applyDnsRecord(fetchFn, config, {
          zone: "example.tld",
          action: "delete",
          record: { type: "TXT", name: "_acme-challenge", value: "never-existed" },
        }),
      ).resolves.toEqual({});
      // nothing to remove -> no setHosts round trip at all (fewer writes to a whole-zone-replace API is strictly safer)
      expect(calls).toHaveLength(1);
    });

    it("propagates the 403/allowlist error message up through applyDnsRecord unchanged", async () => {
      const { fetchFn } = fakeFetch([xmlError("1011150", "IP is not whitelisted")]);
      await expect(
        applyDnsRecord(fetchFn, config, { zone: "example.tld", action: "set", record: { type: "TXT", name: "x", value: "y" } }),
      ).rejects.toThrow(/allowlist/i);
    });

    it("relativizes an absolute record name against the plain zone (cert-letsencrypt-dns01 always sends absolute names, e.g. '_acme-challenge.example.tld')", async () => {
      const { fetchFn, calls } = fakeFetch([xmlWithHosts([]), xmlOk()]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge.example.tld", value: "token" },
      });
      expect(calls[1]).toContain(`HostName1=${encodeURIComponent("_acme-challenge")}`);
      expect(calls[1]).not.toContain("example.tld");
    });

    it("regression: a base domain that's itself a subdomain (not the registered Namecheap domain) is reduced to the real registrable domain, and the record name keeps the full nested label chain -- exactly the real-world 'home.example.com' deployment pattern that used to fail with Namecheap's 'Domain name not found'", async () => {
      const { fetchFn, calls } = fakeFetch([xmlWithHosts([]), xmlOk()]);
      await applyDnsRecord(fetchFn, config, {
        zone: "home.example.com", // the wanfw deployment's own base domain, not what's registered with Namecheap
        action: "set",
        record: { type: "TXT", name: "_acme-challenge.kavita.home.example.com", value: "token" },
      });
      // getHosts/setHosts must target the real registrable domain (SLD=example, TLD=com), not "home.example"/"com".
      expect(calls[0]).toContain("SLD=example");
      expect(calls[0]).toContain("TLD=com");
      expect(calls[1]).toContain("SLD=example");
      expect(calls[1]).toContain("TLD=com");
      // and the Name sent to Namecheap must be relative to that registrable domain, preserving "kavita.home".
      expect(calls[1]).toContain(`HostName1=${encodeURIComponent("_acme-challenge.kavita.home")}`);
    });

    it("relativizes an apex record (record name equal to the zone) to '@'", async () => {
      const { fetchFn, calls } = fakeFetch([xmlWithHosts([]), xmlOk()]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "A", name: "example.tld", value: "1.2.3.4" },
      });
      expect(calls[1]).toContain("HostName1=%40");
    });
  });

  describe("record safety -- getHosts -> setHosts must never lose or alter an unrelated record", () => {
    const dkim =
      "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAu5/abc+def/ghi==";

    it("regression: records whose values contain '/' (DKIM keys, URL redirects) survive a challenge write -- the old tag regex silently skipped them, so setHosts deleted them", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([
          { type: "TXT", name: "google._domainkey", address: dkim },
          { type: "URL", name: "www", address: "http://example.tld/landing/" },
          { type: "A", name: "@", address: "1.1.1.1" },
        ]),
        xmlOk(),
      ]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge", value: "token" },
      });
      const params = setHostsParams(calls[1]!);
      const sent = [1, 2, 3, 4].map((n) => `${params.get(`RecordType${n}`)} ${params.get(`HostName${n}`)} ${params.get(`Address${n}`)}`);
      expect(sent).toContain(`TXT google._domainkey ${dkim}`);
      expect(sent).toContain("URL www http://example.tld/landing/");
      expect(sent).toContain("A @ 1.1.1.1");
      expect(sent).toContain("TXT _acme-challenge token");
    });

    it("decodes XML entities on read, so values go back to Namecheap exactly as they were (not double-encoded)", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([{ type: "TXT", name: "@", address: "&quot;v=spf1 include:_spf.example.tld ~all&quot; &amp; more" }]),
        xmlOk(),
      ]);
      const hosts = await getHosts(fetchFn, config, "example.tld");
      expect(hosts[0]!.address).toBe('"v=spf1 include:_spf.example.tld ~all" & more');

      const second = fakeFetch([
        xmlWithHosts([{ type: "TXT", name: "@", address: "&quot;v=spf1 ~all&quot;" }]),
        xmlOk(),
      ]);
      await applyDnsRecord(second.fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge", value: "token" },
      });
      expect(setHostsParams(second.calls[1]!).get("Address1")).toBe('"v=spf1 ~all"');
      expect(calls).toHaveLength(1);
    });

    it("round-trips each record's MXPref, so MX priorities aren't reset to Namecheap's default of 10", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([
          { type: "MX", name: "@", address: "mx1.mail.example.net.", mxPref: "5" },
          { type: "MX", name: "@", address: "mx2.mail.example.net.", mxPref: "20" },
        ]),
        xmlOk(),
      ]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge", value: "token" },
      });
      const params = setHostsParams(calls[1]!);
      expect(params.get("MXPref1")).toBe("5");
      expect(params.get("MXPref2")).toBe("20");
    });

    it("round-trips the domain's EmailType, so the domain's mail setting isn't reset by a challenge write", async () => {
      const { fetchFn, calls } = fakeFetch([
        xmlWithHosts([{ type: "MX", name: "@", address: "mx.example.net.", mxPref: "10" }], { emailType: "MX" }),
        xmlOk(),
      ]);
      await applyDnsRecord(fetchFn, config, {
        zone: "example.tld",
        action: "set",
        record: { type: "TXT", name: "_acme-challenge", value: "token" },
      });
      expect(setHostsParams(calls[1]!).get("EmailType")).toBe("MX");
    });

    it("refuses to write anything if any <host> tag in the response couldn't be parsed (writing back a partial list would delete the rest)", async () => {
      const malformed = xmlWithHosts([{ type: "A", name: "@", address: "1.1.1.1" }]).replace(
        "</DomainDNSGetHostsResult>",
        `<host HostId="9" Address="something-without-a-type-or-name" /></DomainDNSGetHostsResult>`,
      );
      const { fetchFn, calls } = fakeFetch([malformed, xmlOk()]);
      await expect(
        applyDnsRecord(fetchFn, config, {
          zone: "example.tld",
          action: "set",
          record: { type: "TXT", name: "_acme-challenge", value: "token" },
        }),
      ).rejects.toThrow(/refusing to modify the zone: parsed 1 of 2/);
      expect(calls).toHaveLength(1); // getHosts only -- setHosts never attempted
    });

    it("parses attribute values containing '>' and single-quoted attributes", async () => {
      const xml = `<?xml version="1.0"?><ApiResponse Status="OK"><CommandResponse><DomainDNSGetHostsResult Domain="example.tld"><host Name='@' Type="TXT" Address="a>b/c" TTL="60" /></DomainDNSGetHostsResult></CommandResponse></ApiResponse>`;
      const { fetchFn } = fakeFetch([xml]);
      expect(await getHosts(fetchFn, config, "example.tld")).toEqual([{ type: "TXT", name: "@", address: "a>b/c", ttl: "60" }]);
    });

    it("throws if setHosts doesn't report IsSuccess=\"true\"", async () => {
      const notSuccessful = `<?xml version="1.0"?><ApiResponse Status="OK"><CommandResponse><DomainDNSSetHostsResult Domain="example.tld" IsSuccess="false" /></CommandResponse></ApiResponse>`;
      const { fetchFn } = fakeFetch([notSuccessful]);
      await expect(setHosts(fetchFn, config, "example.tld", [])).rejects.toThrow(/IsSuccess/);
    });

    it("throws on Status=\"ERROR\" even when no <Errors> block explains why", async () => {
      const { fetchFn } = fakeFetch([`<?xml version="1.0"?><ApiResponse Status="ERROR"></ApiResponse>`]);
      await expect(getHosts(fetchFn, config, "example.tld")).rejects.toThrow(NamecheapApiError);
    });
  });

  describe("verifyZone (dns.verify)", () => {
    it("reads the registrable zone without writing, and lists A records by full name", async () => {
      const { fetchFn, methods, calls } = fakeFetch([
        xmlWithHosts([
          { type: "A", name: "*.home", address: "203.0.113.7" },
          { type: "A", name: "@", address: "203.0.113.8" },
          { type: "TXT", name: "@", address: "v=spf1 -all" },
        ]),
      ]);
      const result = await verifyZone(fetchFn, config, "home.example.com");
      expect(result).toEqual({
        zone: "example.com",
        records: 3,
        aRecords: [
          { name: "*.home.example.com", address: "203.0.113.7" },
          { name: "example.com", address: "203.0.113.8" },
        ],
      });
      expect(methods).toEqual(["GET"]);
      expect(calls[0]).toMatch(/Command=namecheap\.domains\.dns\.getHosts/);
    });

    it("surfaces the allowlist error with the fix", async () => {
      const { fetchFn } = fakeFetch([
        '<?xml version="1.0"?><ApiResponse Status="ERROR"><Errors><Error Number="1011150">Invalid request IP: 1.2.3.4</Error></Errors></ApiResponse>',
      ]);
      await expect(verifyZone(fetchFn, config, "example.com")).rejects.toThrow(/add this host's WAN IP to the Namecheap API allowlist/);
    });
  });
});
