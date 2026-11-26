import { atomicWriteFile } from "@wanfw/core-schemas";

export const ORCHESTRATOR_VERSION = "0.1.0";

export type FrameworkPhase = "pending-init" | "reconciling" | "live" | "degraded" | "error";

export interface FrameworkStatus {
  phase: FrameworkPhase;
  /** Heartbeat time -- refreshed every tick, so it says the orchestrator is alive, NOT when it last reconciled (see lastRunAt). */
  ts: string;
  version: string;
  lastError?: { stage: string; plugin?: string; message: string };
  /** When the most recent reconcile run finished. Absent until the first run completes. */
  lastRunAt?: string;
  /** When a run last finished without error (phase live or degraded). */
  lastSuccessAt?: string;
  /** Reconcile runs since the orchestrator started. */
  runCount?: number;
  /** What triggered the most recent run (coalesced sources, e.g. "timer,nudge"). */
  lastTrigger?: string;
  /** How many services failed the most recent run (the rest reconciled). */
  serviceErrorCount?: number;
  /** Per-stage wall-clock time of the most recent run. */
  stageDurationsMs?: Record<string, number>;
}

export interface HeartbeatState {
  current: FrameworkStatus;
}

/**
 * Writes wanfw_status/framework.json atomically every intervalMs while
 * `pre-init state` (no framework document yet) reports phase pending-init.
 * Real phase transitions (reconciling/live/...) land with the reconciler (T3.x).
 */
export function startHeartbeat(
  statusDir: string,
  state: HeartbeatState,
  intervalMs = 10_000,
): { stop: () => void } {
  const filePath = `${statusDir}/framework.json`;

  async function tick(): Promise<void> {
    state.current = { ...state.current, ts: new Date().toISOString() };
    try {
      await atomicWriteFile(filePath, JSON.stringify(state.current), { mode: 0o644 });
    } catch {
      // A transient write failure (e.g. volume briefly unavailable, or the
      // directory disappearing during test teardown) must not crash the
      // process; the next tick retries.
    }
  }

  void tick();
  const timer = setInterval(() => void tick(), intervalMs);

  return {
    stop: () => clearInterval(timer),
  };
}
