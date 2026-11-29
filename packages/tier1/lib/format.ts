/** Small, dependency-free formatting helpers usable on both server and client. */

export function timeAgo(iso: string | undefined | null, now: number = Date.now()): string {
  if (!iso) return "never";
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (Number.isNaN(seconds)) return "unknown";
  if (seconds < 0) return `in ${timeUntil(iso, now)}`;
  if (seconds < 10) return "just now";
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}

export function timeUntil(iso: string, now: number = Date.now()): string {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  if (seconds < 90) return `${Math.max(seconds, 0)}s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} days`;
}

/** Days until an ISO date (negative once past). */
export function daysUntil(iso: string, now: number = Date.now()): number {
  return Math.floor((Date.parse(iso) - now) / 86_400_000);
}

/** An ISO timestamp as a short, unambiguous local date+time (with zone), rendered in the VIEWER's browser. */
export function localTime(iso: string | undefined | null): string {
  if (!iso) return "—";
  // (dateStyle/timeStyle can't be combined with timeZoneName -- Intl throws.)
  return new Date(iso).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** `sha256:3f4e9a...` or `repo@sha256:3f4e...` -> `3f4e9a1b2c3d` (Docker's short form). */
export function shortId(idOrDigest: string | null | undefined): string {
  if (!idOrDigest) return "";
  const at = idOrDigest.indexOf("@");
  const hash = at === -1 ? idOrDigest : idOrDigest.slice(at + 1);
  return (hash.startsWith("sha256:") ? hash.slice(7) : hash).slice(0, 12);
}
