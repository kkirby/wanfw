import type { Logger } from "../logger.js";
import { serviceErrors, type NamedStage, type ReconcileOutcome, type ReconcileRunContext, type StageError } from "./types.js";

/** How many recent run outcomes the engine keeps in memory (GET /status/runs). */
const RECENT_OUTCOMES = 50;

export interface ReconcileEngineOptions {
  stages: NamedStage[];
  log: Logger;
  onOutcome?: (outcome: ReconcileOutcome) => void;
  /** Out-of-pipeline degradations folded into each run's outcome (e.g. the renewal job's paused issuance). */
  degradationSources?: Array<() => StageError | undefined>;
}

/**
 * Level-triggered reconcile loop (§7): trigger sources call `trigger()`
 * (desired-state change, 60s timer, nudge/CLI actions; Docker events and
 * cert-renewal scheduling land with T3.8/T4.6, which is what actually
 * produces those trigger sources). Single reconcile runs at a time; any
 * triggers that arrive while one is in flight coalesce into at most one
 * more run afterward (not one-per-trigger) -- "queued triggers coalesce."
 *
 * The stage pipeline itself (load -> migrate -> resolve -> PLAN -> VALIDATE
 * -> GATE -> EXECUTE -> OBSERVE) is supplied by the caller as an ordered
 * list of named stages; each stage returns ok/error rather than throwing,
 * and a failing stage stops the pipeline for that run without crashing the
 * engine -- the next trigger tries again from the top (no imperative replay,
 * matching the idempotency contract EXECUTE will implement in T3.8).
 */
export class ReconcileEngine {
  private stages: NamedStage[];
  private log: Logger;
  private onOutcome?: (outcome: ReconcileOutcome) => void;
  private degradationSources: Array<() => StageError | undefined>;
  private runningPromise: Promise<void> | null = null;
  private pendingRerun = false;
  private runCount = 0;
  private pendingSources: string[] = [];
  private recent: ReconcileOutcome[] = [];

  constructor(options: ReconcileEngineOptions) {
    this.stages = options.stages;
    this.log = options.log;
    this.onOutcome = options.onOutcome;
    this.degradationSources = options.degradationSources ?? [];
  }

  getRunCount(): number {
    return this.runCount;
  }

  /** The most recent run outcomes, newest first. */
  recentOutcomes(limit = RECENT_OUTCOMES): ReconcileOutcome[] {
    return this.recent.slice(0, limit);
  }

  /** Schedules a reconcile. Safe to call from any trigger source, any number of times. */
  trigger(source: string): Promise<void> {
    this.log.info("reconcile triggered", { source });
    this.pendingSources.push(source);
    if (this.runningPromise) {
      this.pendingRerun = true;
      return this.runningPromise;
    }
    this.runningPromise = (async () => {
      do {
        this.pendingRerun = false;
        await this.runOnce();
      } while (this.pendingRerun);
      this.runningPromise = null;
    })();
    return this.runningPromise;
  }

  private async runOnce(): Promise<void> {
    this.runCount += 1;
    const triggers = this.pendingSources.splice(0);
    const startedAt = new Date().toISOString();
    const ctx: ReconcileRunContext = {};
    let fatal: StageError | undefined;
    const stageDurationsMs: Record<string, number> = {};

    // A stage returning ok:false is a FRAMEWORK failure (bad framework doc,
    // pluginhost unreachable, proxy can't be created): every later stage is
    // skipped except `finally` ones (OBSERVE). A single service's failure is
    // recorded in ctx.serviceErrors by the stage instead, and the run goes
    // on for everyone else.
    for (const stage of this.stages) {
      if (fatal && !stage.finally) continue;
      const started = Date.now();
      let result;
      try {
        result = await stage.run(ctx);
      } catch (err) {
        result = { ok: false, error: { stage: stage.name, message: (err as Error).message } };
      }
      stageDurationsMs[stage.name] = Date.now() - started;
      if (!result.ok) {
        this.log.warn("reconcile stage failed", { stage: stage.name, error: result.error });
        fatal ??= result.error;
      }
    }

    // A stage can flag a non-fatal degradation (T4.6: a served cert with
    // fewer than ESCALATE_WITHIN_DAYS left) via ctx.degraded/ctx.degradedReason
    // without failing the pipeline -- everything still reconciled
    // successfully, it's just running on borrowed time. Failing services
    // degrade the framework the same way.
    //
    // A successful run with no framework document at all is pre-init, not
    // "live" -- every stage no-ops without one, and reporting `live` here
    // made `wanfwctl init` announce "proxy is up" before anything existed.
    const failing = [...serviceErrors(ctx).values()];
    const preInit = !fatal && !(ctx.desiredState as { framework?: unknown } | undefined)?.framework;
    const reasons = [
      ...(ctx.degraded === true && ctx.degradedReason ? [ctx.degradedReason as StageError] : []),
      ...this.degradationSources.map((source) => source()).filter((r): r is StageError => r !== undefined),
    ];
    const degradedReason: StageError | undefined =
      reasons.length === 0 ? undefined : reasons.length === 1 ? reasons[0] : { stage: reasons[0]!.stage, message: reasons.map((r) => r.message).join("; ") };
    const servicesSummary: StageError | undefined =
      failing.length > 0
        ? {
            stage: "services",
            message: `${failing.length} service(s) failing: ${failing.map((e) => `${e.serviceId} (${e.stage}: ${e.message})`).join("; ")}`,
          }
        : undefined;
    const base = {
      startedAt,
      completedAt: new Date().toISOString(),
      runCount: this.runCount,
      triggers,
      serviceErrors: failing,
      stageDurationsMs,
      ...(typeof ctx.executedPlanId === "string" ? { executedPlanId: ctx.executedPlanId } : {}),
    };
    const outcome: ReconcileOutcome = fatal
      ? { ...base, phase: "error", lastError: fatal }
      : preInit
        ? { ...base, phase: "pending-init" }
        : degradedReason || servicesSummary
          ? {
              ...base,
              phase: "degraded",
              lastError:
                degradedReason && servicesSummary
                  ? { stage: degradedReason.stage, message: `${degradedReason.message}; ${servicesSummary.message}` }
                  : (degradedReason ?? servicesSummary)!,
            }
          : { ...base, phase: "live" };

    this.recent.unshift(outcome);
    this.recent.length = Math.min(this.recent.length, RECENT_OUTCOMES);
    this.onOutcome?.(outcome);
  }
}
