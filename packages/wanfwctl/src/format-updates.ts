/** Human-readable `wanfwctl updates` and the update lines of `wanfwctl service show`. */

export interface UpdatePolicy {
  mode: "off" | "notify" | "auto";
  check: string;
  window?: string;
}

export interface ServiceUpdateStatus {
  serviceId: string;
  ref: string;
  policy: UpdatePolicy;
  summary: "off" | "not-checked" | "up-to-date" | "update-available" | "waiting-for-window" | "updating" | "check-failed";
  running?: { imageId: string; digest: string | null; since: string; source: string };
  previous?: { imageId: string; digest: string | null };
  localOnly: boolean;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  checkError?: string;
  available?: { digest?: string; imageId?: string; local?: boolean; since: string; waitingForWindow?: boolean };
  skipped?: { imageId?: string; digest?: string };
  watch?: { imageId: string; fromImageId: string; startedAt: string; until: string };
  lastResult?: { kind: "updated" | "rolled-back" | "failed"; at: string; detail: string; from?: string; to?: string };
}

export interface UpdatesBody {
  generatedAt: string;
  timeZone: string;
  services: ServiceUpdateStatus[];
}

/** `sha256:3f4e9a...` or `repo@sha256:3f4e...` -> `3f4e9a1b2c3d`. */
export function shortId(idOrDigest: string | null | undefined): string {
  if (!idOrDigest) return "";
  const at = idOrDigest.indexOf("@");
  const hash = at === -1 ? idOrDigest : idOrDigest.slice(at + 1);
  return (hash.startsWith("sha256:") ? hash.slice(7) : hash).slice(0, 12);
}

function ago(iso: string | undefined, now: Date): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (seconds < 90) return "just now";
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

function until(iso: string, now: Date): string {
  const seconds = Math.max(0, Math.round((Date.parse(iso) - now.getTime()) / 1000));
  if (seconds < 90) return "in a minute";
  if (seconds < 90 * 60) return `in ${Math.round(seconds / 60)}m`;
  if (seconds < 36 * 3600) return `in ${Math.round(seconds / 3600)}h`;
  return `in ${Math.round(seconds / 86400)}d`;
}

export function modeText(policy: UpdatePolicy): string {
  return policy.mode === "auto" && policy.window ? `auto ${policy.window}` : policy.mode;
}

/** One-line state, as the STATUS column shows it. */
export function statusText(s: ServiceUpdateStatus, now: Date): string {
  switch (s.summary) {
    case "off":
      return "off";
    case "not-checked":
      return "not checked yet";
    case "up-to-date":
      return s.localOnly ? "up to date (local build: watching for rebuilds)" : "up to date";
    case "update-available":
      return `${s.available?.local ? "rebuilt image" : "update"} available (${ago(s.available?.since, now)})`;
    case "waiting-for-window":
      return `update waiting for ${s.policy.window}`;
    case "updating":
      return `installing ${shortId(s.watch?.imageId)}, watching ${s.watch ? until(s.watch.until, now) : ""}`.trim();
    case "check-failed":
      return `check failed: ${s.checkError ?? "unknown error"}`;
  }
}

export function formatUpdates(body: UpdatesBody, now = new Date()): string {
  if (body.services.length === 0) return "No deployed services yet.";
  const rows = body.services.map((s) => [s.serviceId, s.ref, modeText(s.policy), s.policy.mode === "off" ? "-" : s.policy.check, ago(s.lastCheckedAt, now), statusText(s, now)]);
  const header = ["SERVICE", "IMAGE", "MODE", "CHECK", "CHECKED", "STATUS"];
  const widths = header.map((h, i) => Math.min(40, Math.max(h.length, ...rows.map((r) => r[i]!.length))));
  const line = (cols: string[]) =>
    cols.map((c, i) => (i === cols.length - 1 ? c : c.length > widths[i]! ? `${c.slice(0, widths[i]! - 1)}…` : c.padEnd(widths[i]!))).join("  ");
  const lines = [line(header), ...rows.map(line)];

  const recent = body.services.filter((s) => s.lastResult && now.getTime() - Date.parse(s.lastResult.at) < 7 * 86_400_000 && s.lastResult.kind !== "updated");
  if (recent.length > 0) {
    lines.push("");
    for (const s of recent) {
      const r = s.lastResult!;
      lines.push(`${s.serviceId}: ${r.kind === "rolled-back" ? "rolled back" : "update failed"} ${ago(r.at, now)}: ${r.detail}`);
    }
  }
  const available = body.services.filter((s) => s.summary === "update-available");
  if (available.length > 0) {
    lines.push("");
    lines.push(`Install with: ${available.map((s) => `wanfwctl update ${s.serviceId}`).join("; ")}`);
  }
  if (body.services.some((s) => s.policy.window)) {
    lines.push(`Install windows are in ${body.timeZone} time.`);
  }
  return lines.join("\n");
}

/** Lines appended to `wanfwctl service show`. */
export function formatServiceUpdate(s: ServiceUpdateStatus, timeZone: string, now = new Date()): string[] {
  const lines: string[] = [];
  const window = s.policy.mode === "auto" && s.policy.window ? ` (installs ${s.policy.window} ${timeZone})` : "";
  lines.push(`  updates:    ${s.policy.mode}${s.policy.mode === "off" ? "" : `, checked ${s.policy.check}`}${window} -- ${statusText(s, now)}`);
  if (s.running) lines.push(`  running:    ${shortId(s.running.imageId)} since ${s.running.since}${s.running.digest ? "" : " (built locally)"}`);
  if (s.lastResult) lines.push(`  last update: ${s.lastResult.kind} ${ago(s.lastResult.at, now)}: ${s.lastResult.detail}`);
  if (s.summary === "update-available") lines.push(`  install:    wanfwctl update ${s.serviceId}`);
  return lines;
}
