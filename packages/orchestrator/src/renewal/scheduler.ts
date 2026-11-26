/**
 * Renewal decision logic (§9, T4.6): pure and clock-injected so every
 * timing edge (backoff steps, the 30-day renewal window, the 7-day
 * escalation threshold) is unit-testable without real wall-clock waits.
 *
 * Let's Encrypt certs are always 90 days (RFC 8555 doesn't expose a
 * negotiable lifetime, and Let's Encrypt has never issued anything else in
 * production); rather than parsing the issued cert's own X.509 notAfter
 * (a full DER parser this codebase doesn't otherwise need), remaining
 * lifetime is derived from the stored generation's `storedAt` timestamp
 * plus this fixed constant. If a future cert-issuer plugin ever supports a
 * different CA with a different lifetime, this constant is the one place
 * that assumption lives.
 */
export const CERT_LIFETIME_DAYS = 90;
export const RENEW_WITHIN_DAYS = 30;
export const ESCALATE_WITHIN_DAYS = 7;

/** Escalating retry backoff after a failed renewal attempt: 1h, 4h, 12h, then daily forever. */
const BACKOFF_STEPS_MS = [1, 4, 12, 24].map((h) => h * 3600_000);

/** Routine (non-failing, cert not yet in its renewal window) re-checks are paced to about once a day, jittered per cert name so many wanfw instances don't all hit the ACME server at the same moment. */
const DAILY_MS = 24 * 3600_000;
const JITTER_SPREAD_MS = 4 * 3600_000;

export interface RenewalState {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  consecutiveFailures: number;
  /** The real error from the most recent failed renewal attempt, so an operator can see *why* it's retrying, not just that it is. */
  lastError?: { code: string; message: string };
  /** Derived projection of the backoff/pace schedule (`computeNextAttemptAt`), persisted purely for display -- recomputed by the renewal job on every pass and never load-bearing for the due-ness decision itself. */
  nextAttemptAt?: string;
  /** Set while nothing requires or serves this cert; it's deleted once this is old enough (renewal/job.ts). */
  unreferencedSince?: string;
}

export const INITIAL_RENEWAL_STATE: RenewalState = { consecutiveFailures: 0 };

export interface RenewalDecisionInput {
  now: Date;
  certName: string;
  /** `meta.storedAt` of the currently active generation, or undefined if this cert has never been stored. */
  storedAt?: string;
  /** Whether the currently stored generation's SAN set matches what's currently desired (from PLAN's certRequirements.names). */
  namesMatch: boolean;
  /** The stored generation's real expiry, when known -- preferred over storedAt + 90 days. */
  notAfter?: string;
  state: RenewalState;
}

export interface RenewalDecision {
  due: boolean;
  reason: "uncovered" | "san-mismatch" | "renewal-window" | "not-yet-due" | "backoff";
}

function jitterMs(certName: string): number {
  let hash = 0;
  for (let i = 0; i < certName.length; i++) hash = (hash * 31 + certName.charCodeAt(i)) >>> 0;
  return hash % JITTER_SPREAD_MS;
}

/** Earliest instant (epoch ms) an attempt becomes eligible under failure backoff or routine pacing; may be in the past ("eligible now"). The single source of truth both the due-ness decision and the displayed `nextAttemptAt` derive from. */
function nextEligibleAtMs(state: RenewalState, paceMs: number): number {
  if (!state.lastAttemptAt) return 0;
  const last = new Date(state.lastAttemptAt).getTime();
  if (state.consecutiveFailures > 0) {
    return last + BACKOFF_STEPS_MS[Math.min(state.consecutiveFailures - 1, BACKOFF_STEPS_MS.length - 1)]!;
  }
  return last + paceMs;
}

function dueByBackoffOrPace(now: Date, state: RenewalState, paceMs: number): boolean {
  return now.getTime() >= nextEligibleAtMs(state, paceMs);
}

/** Remaining days on the currently stored generation (from its real notAfter when known), or undefined if none has ever been stored. */
export function remainingDays(now: Date, storedAt: string | undefined, notAfter?: string): number | undefined {
  if (!storedAt) return undefined;
  if (notAfter) return (Date.parse(notAfter) - now.getTime()) / 86_400_000;
  const ageMs = now.getTime() - new Date(storedAt).getTime();
  return CERT_LIFETIME_DAYS - ageMs / 86_400_000;
}

/**
 * Decides whether a renewal attempt (a real `cert.ensure` invocation) is
 * due right now. A never-stored or SAN-mismatched cert is "on-demand" --
 * checked (subject only to failure backoff, not the daily pace) on every
 * call -- while a cert that's already covering the right names and not yet
 * within its renewal window is paced to roughly once a day, jittered per
 * name.
 */
export function computeRenewalDecision(input: RenewalDecisionInput): RenewalDecision {
  const { now, certName, storedAt, namesMatch, state, notAfter } = input;

  if (!storedAt || !namesMatch) {
    if (!dueByBackoffOrPace(now, state, 0)) return { due: false, reason: "backoff" };
    return { due: true, reason: storedAt ? "san-mismatch" : "uncovered" };
  }

  const remaining = remainingDays(now, storedAt, notAfter)!;
  if (remaining > RENEW_WITHIN_DAYS) {
    return { due: false, reason: "not-yet-due" };
  }

  // Within the renewal window: pace repeated attempts to roughly once a day
  // (jittered per cert name) once there's no active failure backoff, so a
  // reconcile firing every 60s doesn't hammer the ACME server every tick.
  const paceMs = DAILY_MS + jitterMs(certName);
  if (!dueByBackoffOrPace(now, state, paceMs)) return { due: false, reason: "backoff" };
  return { due: true, reason: "renewal-window" };
}

/**
 * Projects when the next renewal attempt will actually happen, for display
 * (tier1 /certs "next attempt"). Healthy + far from expiry -> the renewal
 * window's start (storedAt + 60d); failing -> lastAttemptAt + the current
 * backoff step; in-window and paced -> lastAttemptAt + daily + jitter.
 * Clamped to `now` so it never displays a moment in the past. Same inputs
 * as `computeRenewalDecision`, same purity/clock-injection contract.
 */
export function computeNextAttemptAt(input: RenewalDecisionInput): string {
  const { now, certName, storedAt, namesMatch, state, notAfter } = input;
  if (!storedAt || !namesMatch) {
    return new Date(Math.max(now.getTime(), nextEligibleAtMs(state, 0))).toISOString();
  }
  const windowStartMs = notAfter
    ? Date.parse(notAfter) - RENEW_WITHIN_DAYS * 86_400_000
    : new Date(storedAt).getTime() + (CERT_LIFETIME_DAYS - RENEW_WITHIN_DAYS) * 86_400_000;
  const eligibleMs = nextEligibleAtMs(state, DAILY_MS + jitterMs(certName));
  return new Date(Math.max(now.getTime(), windowStartMs, eligibleMs)).toISOString();
}

/** True once the currently *served* cert (regardless of whether a renewal is in flight or backing off) has fewer than ESCALATE_WITHIN_DAYS left -- or never existed at all while names are required. */
export function isEscalated(now: Date, storedAt: string | undefined, namesRequired: boolean): boolean {
  if (!namesRequired) return false;
  if (!storedAt) return true; // exposure is configured but nothing has ever been issued
  return remainingDays(now, storedAt)! < ESCALATE_WITHIN_DAYS;
}
