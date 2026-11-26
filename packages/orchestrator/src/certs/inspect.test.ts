import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { assertCertName, certCovers, inspectCertificate } from "./inspect.js";

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");

describe("certificate inspection", () => {
  it("reads the leaf's real SANs and validity window from a PEM chain", () => {
    const inspected = inspectCertificate(`${fixture("other-cert.pem")}\n${fixture("cert.pem")}`, fixture("other-key.pem"));
    expect(inspected.names).toEqual(["*.example.tld"]); // the first cert in the chain is the leaf
    expect(Date.parse(inspected.notAfter)).toBeGreaterThan(Date.parse(inspected.notBefore));
  });

  it("wildcard coverage is exactly one label deep", () => {
    expect(certCovers(["*.example.tld"], "jellyfin.example.tld")).toBe(true);
    expect(certCovers(["*.example.tld"], "JELLYFIN.example.tld")).toBe(true);
    expect(certCovers(["*.example.tld"], "a.b.example.tld")).toBe(false);
    expect(certCovers(["*.example.tld"], "example.tld")).toBe(false);
    expect(certCovers(["example.tld", "*.example.tld"], "example.tld")).toBe(true);
    expect(certCovers(["jellyfin.example.tld"], "kavita.example.tld")).toBe(false);
  });

  it("cert names are a safe directory-name alphabet", () => {
    expect(() => assertCertName("svc-jellyfin")).not.toThrow();
    expect(() => assertCertName("wildcard.example.tld")).not.toThrow();
    for (const bad of ["../x", "a/b", "", "UPPER", "a..b", 7]) expect(() => assertCertName(bad)).toThrow();
  });
});
