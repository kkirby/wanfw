import type { DesiredState } from "../desired-state/index.js";

export interface StageError {
  stage: string;
  plugin?: string;
  message: string;
}

/** Mutable context threaded through the stage pipeline; each stage may read and add to it. */
export interface ReconcileRunContext {
  desiredState?: DesiredState;
  [key: string]: unknown;
}

export interface StageResult {
  ok: boolean;
  error?: StageError;
}

export type Stage = (ctx: ReconcileRunContext) => Promise<StageResult>;

export interface NamedStage {
  name: string;
  run: Stage;
  /**
   * Runs even after an earlier stage failed fatally (OBSERVE): status
   * documents must be rewritten every run, or a failure anywhere upstream
   * freezes every service's last status -- typically "live" -- in place.
   */
  finally?: boolean;
}

/** One service's failure in one stage. Recorded instead of failing the whole run, so one bad service never blocks the rest. */
export interface ServiceError {
  serviceId: string;
  stage: string;
  plugin?: string;
  message: string;
}

/** The services that failed somewhere in this run (stages skip them from then on). */
export function serviceErrors(ctx: ReconcileRunContext): Map<string, ServiceError> {
  let errors = ctx.serviceErrors as Map<string, ServiceError> | undefined;
  if (!errors) {
    errors = new Map();
    ctx.serviceErrors = errors;
  }
  return errors;
}

/** Records a service's failure (its first one wins -- later stages skip it, so there's normally only one). */
export function recordServiceError(ctx: ReconcileRunContext, error: ServiceError): void {
  const errors = serviceErrors(ctx);
  if (!errors.has(error.serviceId)) errors.set(error.serviceId, { ...error, message: readableDockerError(error.message) });
}

/**
 * Docker API errors arrive as "(HTTP code 400) bad parameter - <what's
 * actually wrong>"; the operator only needs the part after the dash, plus
 * a hint for the most common one.
 */
export function readableDockerError(message: string): string {
  const stripped = message.replace(/^\(HTTP code \d{3}\) [a-z ]+ - /, "").trim();
  const missingBind = /bind source path does not exist: (\S+)/.exec(stripped);
  if (missingBind) return `${stripped} -- create ${missingBind[1]} on the host, or fix the mount in the service's settings`;
  return stripped;
}

export function serviceFailed(ctx: ReconcileRunContext, serviceId: string): boolean {
  return (ctx.serviceErrors as Map<string, ServiceError> | undefined)?.has(serviceId) ?? false;
}

export type ReconcilePhase = "pending-init" | "reconciling" | "live" | "degraded" | "error";

export interface ReconcileOutcome {
  phase: ReconcilePhase;
  lastError?: StageError;
  startedAt: string;
  completedAt: string;
  /** 1-based count of runs since the orchestrator started. */
  runCount: number;
  /** Every trigger source coalesced into this run, in arrival order (e.g. ["timer", "nudge"]). */
  triggers: string[];
  /** Services that failed this run (the rest still reconciled). */
  serviceErrors: ServiceError[];
  /** Wall-clock milliseconds per stage that ran. */
  stageDurationsMs: Record<string, number>;
  /** EXECUTE's journal plan id for this run, if it got that far (keys the journal steps). */
  executedPlanId?: string;
}
