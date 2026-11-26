import { X509Certificate, createPrivateKey } from "node:crypto";

/** Cert names become directory names under wanfw_certs: keep them to a safe, boring alphabet (no `/`, no `..`). */
const CERT_NAME_RE = /^[a-z0-9][a-z0-9.-]{0,120}$/;

export class CertRejectedError extends Error {}

export function assertCertName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !CERT_NAME_RE.test(name) || name.includes("..")) {
    throw new CertRejectedError(`invalid cert name ${JSON.stringify(name)}: must match ${CERT_NAME_RE} with no '..'`);
  }
}

export interface InspectedCertificate {
  /** DNS names the leaf certificate actually covers (subjectAltName), e.g. ["*.example.tld"]. */
  names: string[];
  notBefore: string;
  notAfter: string;
  issuer: string;
  serialNumber: string;
}

/**
 * Parses the leaf (first) certificate of a PEM chain and proves the key
 * belongs to it. A cert/key mismatch stored as current would make the
 * proxy fail to reload for EVERY route, so it's refused here, at the host
 * API boundary where plugin-supplied bytes arrive -- and the cert's own
 * SANs and expiry are what gets recorded, not whatever the plugin claims.
 */
export function inspectCertificate(certPem: string, keyPem: string): InspectedCertificate {
  let cert: X509Certificate;
  try {
    const leaf = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(certPem)?.[0];
    if (!leaf) throw new Error("no PEM certificate found");
    cert = new X509Certificate(leaf);
  } catch (err) {
    throw new CertRejectedError(`certificate could not be parsed: ${(err as Error).message}`);
  }
  let matches: boolean;
  try {
    matches = cert.checkPrivateKey(createPrivateKey(keyPem));
  } catch (err) {
    throw new CertRejectedError(`private key could not be parsed: ${(err as Error).message}`);
  }
  if (!matches) throw new CertRejectedError("the private key does not belong to this certificate");

  const names = (cert.subjectAltName ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("DNS:"))
    .map((entry) => entry.slice(4).toLowerCase());
  return {
    names,
    notBefore: new Date(cert.validFrom).toISOString(),
    notAfter: new Date(cert.validTo).toISOString(),
    issuer: cert.issuer.replace(/\n/g, ", "),
    serialNumber: cert.serialNumber,
  };
}

/** Whether `cert` covers `hostname`: an exact SAN match, or a single-label wildcard (`*.example.tld` covers `a.example.tld`, not `a.b.example.tld` or `example.tld`). */
export function certCovers(names: string[], hostname: string): boolean {
  const host = hostname.toLowerCase();
  return names.some((name) => {
    if (name === host) return true;
    if (!name.startsWith("*.")) return false;
    const suffix = name.slice(1); // ".example.tld"
    if (!host.endsWith(suffix)) return false;
    const label = host.slice(0, -suffix.length);
    return label.length > 0 && !label.includes(".");
  });
}
