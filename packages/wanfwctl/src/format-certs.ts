/** Human-readable `wanfwctl cert list`. */

export interface CertListBody {
  certs: Array<{
    name: string;
    currentGeneration: number;
    meta?: { names?: string[]; notAfter?: string; storedAt?: string };
    renewal?: {
      consecutiveFailures?: number;
      lastError?: { message?: string };
      nextAttemptAt?: string;
      unreferencedSince?: string;
    };
  }>;
}

function day(iso: string | undefined): string {
  return iso ? iso.slice(0, 10) : "-";
}

export function formatCertList(body: CertListBody): string {
  const certs = body.certs ?? [];
  if (certs.length === 0) return "No certificates stored yet.";
  const rows = certs.map((c) => {
    const r = c.renewal ?? {};
    const status = r.unreferencedSince
      ? `unused since ${day(r.unreferencedSince)} (deleted after 7 days)`
      : r.consecutiveFailures
        ? `FAILING x${r.consecutiveFailures}: ${r.lastError?.message ?? "unknown"}${r.nextAttemptAt ? ` (next try ${r.nextAttemptAt})` : ""}`
        : c.currentGeneration > 0
          ? `ok${r.nextAttemptAt ? ` (next check ${day(r.nextAttemptAt)})` : ""}`
          : "not issued yet";
    return [c.name, day(c.meta?.notAfter), (c.meta?.names ?? []).join(", ") || "-", status];
  });
  const header = ["CERT", "EXPIRES", "NAMES", "STATUS"];
  const widths = header.map((h, i) => Math.min(40, Math.max(h.length, ...rows.map((row) => row[i]!.length))));
  const line = (cols: string[]) =>
    cols.map((col, i) => (i === cols.length - 1 ? col : col.length > widths[i]! ? `${col.slice(0, widths[i]! - 1)}…` : col.padEnd(widths[i]!))).join("  ");
  return [line(header), ...rows.map(line)].join("\n");
}
