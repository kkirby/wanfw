import type { InvokeLimits } from "./invoke-plugin.js";

/**
 * Resource limits for one plugin invocation, in ONE place (they used to be
 * hardcoded separately in the reconcile invoker, the admin socket's invoke
 * route, and wanfwctl).
 *
 * memMb is a `prlimit --as` ceiling on *virtual* address space, not
 * resident memory. V8 reserves a large CodeRange/heap arena at startup
 * regardless of actual usage, so a limit much below this kills even an
 * idle Node process before it does anything. The safe floor is
 * host/kernel-dependent: 768MB worked on the machine T2.6 was built on,
 * GitHub Actions' ubuntu-latest needed more (SharedHeapDeserializer OOM,
 * surfacing as "connection closed" invoke failures), hence 1536MB.
 */
export const DEFAULT_INVOKE_LIMITS: InvokeLimits = { wallMs: 30_000, memMb: 1536, cpuSeconds: 30 };

/**
 * Per-task overrides. `cert.ensure` waits on real DNS propagation and ACME
 * validation -- routinely longer than 30s against a real DNS provider -- so
 * under the default wall clock it was SIGKILLed mid-issuance, skipping its
 * own cleanup and leaving `_acme-challenge` TXT records behind. Its own
 * poll caps (cert-letsencrypt-dns01/src/cert-ensure.ts) are sized to fit
 * inside this.
 */
const TASK_LIMITS: Record<string, Partial<InvokeLimits>> = {
  "cert.ensure": { wallMs: 15 * 60_000, cpuSeconds: 120 },
};

/** The limits for `task`, with any caller-supplied overrides applied on top. */
export function limitsForTask(task: string, overrides: Partial<InvokeLimits> = {}): InvokeLimits {
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => typeof v === "number")) as Partial<InvokeLimits>;
  return { ...DEFAULT_INVOKE_LIMITS, ...TASK_LIMITS[task], ...defined };
}

/** How long the orchestrator waits on the pluginhost for an invocation's result: the child's own wall clock plus a grace period for spawn, hashing, and teardown. */
export function rpcTimeoutFor(limits: InvokeLimits): number {
  return limits.wallMs + 30_000;
}
