/**
 * Image update policy: per service (`spec.updates` in the service
 * document), falling back to the framework-wide defaults
 * (`spec.updates` in the framework document), falling back to these.
 */
export type UpdateMode = "off" | "notify" | "auto";
export type CheckInterval = "hourly" | "6h" | "daily" | "weekly";

export interface UpdatePolicy {
  mode: UpdateMode;
  check: CheckInterval;
  /** auto only: install updates only inside this local-time window, `HH:MM-HH:MM` (may cross midnight). */
  window?: string;
}

export const DEFAULT_UPDATE_POLICY: UpdatePolicy = { mode: "notify", check: "daily" };

const MODES: readonly UpdateMode[] = ["off", "notify", "auto"];
const INTERVALS: Record<CheckInterval, number> = {
  hourly: 3600_000,
  "6h": 6 * 3600_000,
  daily: 24 * 3600_000,
  weekly: 7 * 24 * 3600_000,
};
export const WINDOW_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

interface PartialPolicy {
  mode?: unknown;
  check?: unknown;
  window?: unknown;
}

function pick(source: unknown): PartialPolicy {
  return source && typeof source === "object" ? (source as PartialPolicy) : {};
}

/** The policy that applies to one service. Unknown values (a hand-edited doc) fall back rather than throw; the schema rejects them on save. */
export function effectiveUpdatePolicy(serviceUpdates: unknown, frameworkUpdates: unknown): UpdatePolicy {
  const svc = pick(serviceUpdates);
  const fw = pick(frameworkUpdates);
  const mode = [svc.mode, fw.mode].find((m): m is UpdateMode => MODES.includes(m as UpdateMode)) ?? DEFAULT_UPDATE_POLICY.mode;
  const check = [svc.check, fw.check].find((c): c is CheckInterval => typeof c === "string" && c in INTERVALS) ?? DEFAULT_UPDATE_POLICY.check;
  const window = [svc.window, fw.window].find((w): w is string => typeof w === "string" && WINDOW_PATTERN.test(w));
  return { mode, check, ...(window ? { window } : {}) };
}

export function checkIntervalMs(check: CheckInterval): number {
  return INTERVALS[check];
}

/** Whether `now` (in the orchestrator's local time zone, i.e. its TZ) falls inside `window`. No window means any time. */
export function isInWindow(window: string | undefined, now: Date): boolean {
  if (!window) return true;
  const m = WINDOW_PATTERN.exec(window);
  if (!m) return true;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const minute = now.getHours() * 60 + now.getMinutes();
  if (start === end) return true;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** The orchestrator's time zone name, for showing windows unambiguously ("03:00-05:00 America/Chicago"). */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
