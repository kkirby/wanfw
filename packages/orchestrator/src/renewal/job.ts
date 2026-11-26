import type { Logger } from "../logger.js";
import type { PluginInvoker, CertRequirementsHolder } from "../reconciler/plan-stage.js";
import type { FrameworkRolesHolder } from "../reconciler/core-stages.js";
import type { StageError } from "../reconciler/types.js";
import type { CertRequirement } from "../certs/requirements.js";
import { computeNextAttemptAt, computeRenewalDecision, type RenewalDecision, type RenewalState } from "./scheduler.js";

export interface StoredCertMeta {
  storedAt: string;
  names: string[];
  notAfter?: string;
}

export interface RenewalJobDeps {
  invokePlugin: PluginInvoker;
  rolesHolder: FrameworkRolesHolder;
  /** Latest cert requirements + which stored certs are serving routes (PLAN updates both every run). */
  requirementsHolder: CertRequirementsHolder & { servedCertNames?: string[] };
  readCertMeta: (certName: string) => StoredCertMeta | undefined;
  listCertNames: () => string[];
  readRenewalState: (certName: string) => RenewalState;
  writeRenewalState: (certName: string, state: RenewalState) => void;
  removeCert: (certName: string) => void;
  /** Called after a cert was issued, so a reconcile puts it in front of the routes. */
  onCertIssued: () => void;
  /** Deletes `_acme-challenge` TXT records the DNS broker set at or after `since` and that are still present (an invocation killed mid-flight skips its own cleanup). Returns how many it removed. */
  cleanupChallengeRecords?: (since: string) => Promise<number>;
  log: Logger;
  now?: () => Date;
  /** Minimum time between two issuance attempts (any certs) -- pacing for ACME rate limits. */
  minSpacingMs?: number;
}

/** Certs nothing requires or serves are deleted this long after they became unreferenced (re-adding the service in time reuses it). */
export const UNREFERENCED_CERT_TTL_MS = 7 * 24 * 3600_000;
/** This many different certs failing recently pauses all new issuance (one broken DNS provider shouldn't multiply into N failing ACME orders). */
export const CIRCUIT_BREAKER_FAILING_CERTS = 3;
const CIRCUIT_BREAKER_WINDOW_MS = 6 * 3600_000;

const REASON_PRIORITY: Record<RenewalDecision["reason"], number> = {
  uncovered: 0,
  "san-mismatch": 1,
  "renewal-window": 2,
  "not-yet-due": 3,
  backoff: 4,
};

export interface RenewalTickResult {
  attempted?: { certName: string; ok: boolean; reason: RenewalDecision["reason"] };
  skipped?: "no-requirements" | "no-issuer" | "nothing-due" | "spacing" | "circuit-breaker";
  removed: string[];
}

/**
 * Cert issuance and renewal, as its own job instead of a stage inside every
 * reconcile: one ACME order can take minutes (DNS propagation), and running
 * it inline held every deploy behind it. Each tick (every 60s, or on
 * `kick`) looks at the current requirements and issues AT MOST ONE due
 * cert -- uncovered first, then names that changed, then renewals --
 * spaced at least `minSpacingMs` apart, and pauses entirely while several
 * different certs are failing (a broken DNS provider). Requirements no
 * longer needed are never renewed; a stored cert nothing requires or serves
 * is deleted after UNREFERENCED_CERT_TTL_MS.
 */
export class RenewalJob {
  private running: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  private lastAttemptAtMs = 0;
  private breaker: StageError | undefined;
  private bypassSpacingOnce = false;

  constructor(private readonly deps: RenewalJobDeps) {}

  start(intervalMs = 60_000): void {
    this.timer = setInterval(() => this.kick("timer"), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Why issuance is paused, if it is (folded into the framework's degraded reason). */
  degradedReason(): StageError | undefined {
    return this.breaker;
  }

  /** Runs a tick now (or right after the one in flight). An operator's explicit retry (`bypassSpacing`) isn't held back by the automatic pacing. */
  kick(reason: string, options: { bypassSpacing?: boolean } = {}): Promise<void> {
    this.deps.log.info("renewal job kicked", { component: "renewal", reason });
    if (options.bypassSpacing) this.bypassSpacingOnce = true;
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.tick();
        } catch (err) {
          this.deps.log.error("renewal tick failed", { component: "renewal", error: (err as Error).message });
        }
      } while (this.again);
      this.running = null;
    })();
    return this.running;
  }

  async tick(): Promise<RenewalTickResult> {
    const now = this.deps.now?.() ?? new Date();
    const requirements = this.deps.requirementsHolder.current;
    const removed = this.collectUnreferenced(now);
    if (!requirements || requirements.certs.length === 0) return { skipped: "no-requirements", removed };
    const issuer = this.deps.rolesHolder.roles.certIssuer;
    if (!issuer) return { skipped: "no-issuer", removed };

    const candidates = requirements.certs.map((req) => {
      const meta = this.deps.readCertMeta(req.certName);
      const state = this.deps.readRenewalState(req.certName);
      const metaNames = new Set((meta?.names ?? []).map((n) => n.toLowerCase()));
      const input = {
        now,
        certName: req.certName,
        storedAt: meta?.storedAt,
        notAfter: meta?.notAfter,
        namesMatch: meta !== undefined && req.names.every((n) => metaNames.has(n.toLowerCase())),
        state,
      };
      let effective = state;
      // A matching cert issued out-of-band after the last recorded failure
      // (e.g. a manual `wanfwctl plugin invoke ... cert.ensure` while
      // debugging) means those failures are stale -- clear them, or the
      // UI shows "N failed attempts" forever over a healthy cert.
      if (input.namesMatch && state.consecutiveFailures > 0 && meta && (!state.lastAttemptAt || Date.parse(meta.storedAt) > Date.parse(state.lastAttemptAt))) {
        effective = { lastSuccessAt: meta.storedAt, consecutiveFailures: 0 };
      }
      const decision = computeRenewalDecision({ ...input, state: effective });
      const projected = computeNextAttemptAt({ ...input, state: effective });
      if (effective !== state || state.nextAttemptAt !== projected) {
        this.deps.writeRenewalState(req.certName, { ...effective, nextAttemptAt: projected });
      }
      return { req, meta, state: effective, decision };
    });

    const recentlyFailing = candidates.filter(
      (c) => c.state.consecutiveFailures > 0 && c.state.lastAttemptAt && now.getTime() - Date.parse(c.state.lastAttemptAt) < CIRCUIT_BREAKER_WINDOW_MS,
    );
    if (recentlyFailing.length >= CIRCUIT_BREAKER_FAILING_CERTS) {
      this.breaker = {
        stage: "certs",
        message: `certificate issuance paused: ${recentlyFailing.length} certificates are failing (last error: ${recentlyFailing[0]!.state.lastError?.message ?? "unknown"}) -- fix the cause, then retry one from tier1's Certs page or \`wanfwctl cert renew\``,
      };
      return { skipped: "circuit-breaker", removed };
    }
    this.breaker = undefined;

    const due = candidates
      .filter((c) => c.decision.due)
      .sort(
        (a, b) =>
          REASON_PRIORITY[a.decision.reason] - REASON_PRIORITY[b.decision.reason] ||
          Date.parse(a.meta?.notAfter ?? a.meta?.storedAt ?? "1970-01-01") - Date.parse(b.meta?.notAfter ?? b.meta?.storedAt ?? "1970-01-01") ||
          a.req.certName.localeCompare(b.req.certName),
      );
    if (due.length === 0) return { skipped: "nothing-due", removed };
    const bypass = this.bypassSpacingOnce;
    this.bypassSpacingOnce = false;
    if (!bypass && now.getTime() - this.lastAttemptAtMs < (this.deps.minSpacingMs ?? 120_000)) return { skipped: "spacing", removed };

    const next = due[0]!;
    const ok = await this.issue(issuer, next.req, next.state, now);
    return { attempted: { certName: next.req.certName, ok, reason: next.decision.reason }, removed };
  }

  private async issue(issuerId: string, req: CertRequirement, state: RenewalState, now: Date): Promise<boolean> {
    this.lastAttemptAtMs = now.getTime();
    const attemptedAt = now.toISOString();
    this.deps.log.info("issuing certificate", { component: "renewal", certName: req.certName, names: req.names });
    const result = await this.deps.invokePlugin(issuerId, "cert.ensure", { certName: req.certName, names: req.names, zone: req.zone });
    const after = this.deps.now?.() ?? new Date();

    let next: RenewalState;
    if (result.ok) {
      next = { lastAttemptAt: attemptedAt, lastSuccessAt: after.toISOString(), consecutiveFailures: 0 };
      this.deps.log.info("certificate issued", { component: "renewal", certName: req.certName });
    } else {
      next = {
        ...state,
        lastAttemptAt: attemptedAt,
        consecutiveFailures: state.consecutiveFailures + 1,
        lastError: { code: result.error?.code ?? "invoke_failed", message: result.error?.message ?? "cert.ensure failed" },
      };
      this.deps.log.warn("certificate issuance failed", { component: "renewal", certName: req.certName, error: next.lastError });
    }
    const meta = this.deps.readCertMeta(req.certName);
    next.nextAttemptAt = computeNextAttemptAt({
      now: after,
      certName: req.certName,
      storedAt: meta?.storedAt,
      notAfter: meta?.notAfter,
      namesMatch: result.ok,
      state: next,
    });
    this.deps.writeRenewalState(req.certName, next);

    if (this.deps.cleanupChallengeRecords) {
      try {
        const cleaned = await this.deps.cleanupChallengeRecords(attemptedAt);
        if (cleaned > 0) this.deps.log.warn("removed leftover DNS-01 challenge records", { component: "renewal", certName: req.certName, count: cleaned });
      } catch (err) {
        this.deps.log.warn("could not clean up DNS-01 challenge records", { component: "renewal", error: (err as Error).message });
      }
    }
    if (result.ok) this.deps.onCertIssued();
    return result.ok;
  }

  /** Marks stored certs nothing requires or serves, and deletes them once they've been unreferenced for UNREFERENCED_CERT_TTL_MS. */
  private collectUnreferenced(now: Date): string[] {
    const requirements = this.deps.requirementsHolder.current;
    if (!requirements) return []; // never act before PLAN has produced a picture
    const keep = new Set([...requirements.certs.map((c) => c.certName), ...(this.deps.requirementsHolder.servedCertNames ?? [])]);
    const removed: string[] = [];
    for (const name of this.deps.listCertNames()) {
      const state = this.deps.readRenewalState(name);
      if (keep.has(name)) {
        if (state.unreferencedSince) {
          const { unreferencedSince: _drop, ...rest } = state;
          this.deps.writeRenewalState(name, rest);
        }
        continue;
      }
      if (!state.unreferencedSince) {
        this.deps.writeRenewalState(name, { ...state, unreferencedSince: now.toISOString() });
      } else if (now.getTime() - Date.parse(state.unreferencedSince) > UNREFERENCED_CERT_TTL_MS) {
        this.deps.removeCert(name);
        removed.push(name);
        this.deps.log.info("removed a certificate nothing uses anymore", { component: "renewal", certName: name });
      }
    }
    return removed;
  }
}
