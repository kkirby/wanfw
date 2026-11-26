/** Human-readable `wanfwctl services` and `wanfwctl service show`. */

export interface ServiceStatus {
  serviceId: string;
  phase: string;
  endpoints?: string[];
  containerName?: string;
  container?: { name: string; state: string; health?: string; restartCount: number; exitCode?: number; image: string; startedAt?: string };
  cert?: { name?: string; source: string; preferred?: string; notAfter?: string; renewalError?: string };
  lastError?: { stage?: string; plugin?: string; message?: string };
  observedAt?: string;
}

function certSummary(s: ServiceStatus): string {
  if (!s.cert) return "-";
  if (s.cert.source === "internal") return "none yet";
  return `${s.cert.name}${s.cert.source === "fallback" ? " (temp)" : ""}`;
}

export function formatServices(services: ServiceStatus[]): string {
  if (services.length === 0) return "No services yet. Add one in the web UI (Services -> Add service).";
  const rows = services.map((s) => [
    s.serviceId,
    s.phase,
    s.endpoints?.[0] ?? "-",
    s.container ? s.container.state : "-",
    certSummary(s),
    s.lastError?.message ?? "",
  ]);
  const header = ["SERVICE", "PHASE", "HOSTNAME", "CONTAINER", "CERT", "PROBLEM"];
  const widths = header.map((h, i) => Math.min(36, Math.max(h.length, ...rows.map((r) => r[i]!.length))));
  const line = (cols: string[]) =>
    cols.map((c, i) => (i === cols.length - 1 ? c : c.length > widths[i]! ? `${c.slice(0, widths[i]! - 1)}…` : c.padEnd(widths[i]!))).join("  ");
  return [line(header), ...rows.map(line)].join("\n");
}

export function formatService(s: ServiceStatus): string {
  const lines = [`${s.serviceId}: ${s.phase}`];
  if (s.endpoints?.[0]) lines.push(`  url:        https://${s.endpoints[0]}`);
  if (s.lastError) lines.push(`  problem:    [${[s.lastError.stage, s.lastError.plugin].filter(Boolean).join("/")}] ${s.lastError.message}`);
  if (s.container) {
    const c = s.container;
    lines.push(`  container:  ${c.name} (${c.state}${c.health ? `, ${c.health}` : ""}${c.restartCount ? `, restarted ${c.restartCount}x` : ""}${c.exitCode !== undefined && c.state !== "running" ? `, exit ${c.exitCode}` : ""})`);
    lines.push(`  image:      ${c.image}`);
    if (c.startedAt) lines.push(`  started:    ${c.startedAt}`);
  } else {
    lines.push("  container:  not created yet");
  }
  if (s.cert) {
    lines.push(
      `  cert:       ${s.cert.source === "internal" ? `none trusted yet (waiting for ${s.cert.preferred ?? "issuance"})` : s.cert.name}${s.cert.notAfter ? `, expires ${s.cert.notAfter}` : ""}`,
    );
    if (s.cert.renewalError) lines.push(`  cert error: ${s.cert.renewalError}`);
  }
  if (s.observedAt) lines.push(`  checked:    ${s.observedAt}`);
  if (s.containerName) lines.push(`  logs:       wanfwctl logs ${s.serviceId}`);
  return lines.join("\n");
}
