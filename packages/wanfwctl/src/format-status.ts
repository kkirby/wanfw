/** Human-readable `wanfwctl status`: framework health, then where to point the router. */

export interface StatusBody {
  phase?: string;
  ts?: string;
  lastRunAt?: string;
  lastSuccessAt?: string;
  runCount?: number;
  lastTrigger?: string;
  serviceErrorCount?: number;
  lastError?: { stage?: string; plugin?: string; message?: string };
  exposure?: ExposureBody | null;
}

export interface ExposureBody {
  provider?: string | null;
  driver?: string | null;
  parent?: string;
  subnet?: string;
  ipRange?: string;
  plannedIp?: string;
  actualIp?: string;
  pinned?: boolean;
  mac?: string;
  hostPorts?: number[];
  proxyState?: string | null;
  forwardInstructions?: string[];
  problems?: string[];
  observedAt?: string;
}

function ago(iso: string | undefined, now: Date): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

export function formatStatus(body: StatusBody, now: Date = new Date()): string {
  const lines: string[] = [];
  const phase = body.phase ?? "unknown";
  lines.push(`Framework: ${phase}${phase === "pending-init" ? " (run `wanfwctl init`)" : ""}`);
  lines.push(
    `  last reconcile: ${ago(body.lastRunAt, now)}` +
      (body.runCount !== undefined ? ` (run #${body.runCount}${body.lastTrigger ? `, triggered by ${body.lastTrigger}` : ""})` : ""),
  );
  if (body.lastSuccessAt && body.lastSuccessAt !== body.lastRunAt) lines.push(`  last success:   ${ago(body.lastSuccessAt, now)}`);
  if (body.serviceErrorCount) {
    lines.push(`  services failing: ${body.serviceErrorCount} (the rest reconciled normally)`);
  }
  if (body.lastError) {
    const where = [body.lastError.stage, body.lastError.plugin].filter(Boolean).join("/");
    lines.push(`  ${phase === "degraded" ? "warning" : "error"}: ${where ? `[${where}] ` : ""}${body.lastError.message ?? "unknown"}`);
  }

  const x = body.exposure;
  lines.push("");
  if (!x) {
    lines.push("Proxy exposure: not observed yet (the first reconcile hasn't reached the proxy)");
    return lines.join("\n");
  }
  const network = [x.driver, x.parent ? `on ${x.parent}` : undefined].filter(Boolean).join(" ");
  lines.push(`Proxy exposure: ${x.provider ?? "no network provider"}${network ? ` (${network})` : ""}`);
  lines.push(`  proxy container: ${x.proxyState ?? "missing"}`);
  // Only a macvlan address is something the router forwards to; on a bridge network it's Docker-internal.
  if (x.actualIp && x.driver === "macvlan") {
    lines.push(`  proxy address:   ${x.actualIp}${x.pinned ? " (pinned)" : " (not pinned yet)"}${x.mac ? `  MAC ${x.mac}` : ""}`);
  } else if (x.hostPorts && x.hostPorts.length > 0) {
    lines.push(`  published on this host's ports: ${x.hostPorts.join(", ")}`);
  }
  if (x.forwardInstructions && x.forwardInstructions.length > 0) {
    lines.push("  forward on your router:");
    for (const f of x.forwardInstructions) lines.push(`    ${f}`);
  }
  if (x.driver === "macvlan" && x.actualIp) {
    lines.push(`  note: this host itself can't reach ${x.actualIp} (macvlan hairpin); test from another device.`);
  }
  for (const p of x.problems ?? []) lines.push(`  problem: ${p}`);
  return lines.join("\n");
}
