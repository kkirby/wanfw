import { describe, expect, it } from "vitest";
import { createLogger } from "../logger.js";
import { ReconcileEngine } from "./engine.js";
import { recordServiceError, type NamedStage, type ReconcileOutcome } from "./types.js";

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A load stage that yields a desired state WITH a framework doc -- the post-init case. */
const loadInitialized: NamedStage = {
  name: "load",
  run: async (ctx) => {
    ctx.desiredState = { framework: { spec: {} }, services: new Map() } as never;
    return { ok: true };
  },
};

describe("ReconcileEngine", () => {
  it("runs every stage in order on a successful pipeline and reports phase=live", async () => {
    const order: string[] = [];
    const stages: NamedStage[] = [
      { name: "load", run: async (ctx) => (order.push("load"), loadInitialized.run(ctx)) },
      { name: "resolve", run: async () => (order.push("resolve"), { ok: true }) },
      { name: "plan", run: async () => (order.push("plan"), { ok: true }) },
    ];
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({ stages, log: createLogger("test"), onOutcome: (o) => outcomes.push(o) });

    await engine.trigger("test");

    expect(order).toEqual(["load", "resolve", "plan"]);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.phase).toBe("live");
  });

  it("stops the pipeline at the first failing stage and reports the structured error", async () => {
    const order: string[] = [];
    const stages: NamedStage[] = [
      { name: "load", run: async () => (order.push("load"), { ok: true }) },
      {
        name: "resolve",
        run: async () => (
          order.push("resolve"), { ok: false, error: { stage: "resolve", plugin: "deploy-docker", message: "missing role" } }
        ),
      },
      { name: "plan", run: async () => (order.push("plan"), { ok: true }) },
    ];
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({ stages, log: createLogger("test"), onOutcome: (o) => outcomes.push(o) });

    await engine.trigger("test");

    expect(order).toEqual(["load", "resolve"]); // plan never runs
    expect(outcomes[0]?.phase).toBe("error");
    expect(outcomes[0]?.lastError).toEqual({ stage: "resolve", plugin: "deploy-docker", message: "missing role" });
  });

  it("a stage that throws is treated as a structured failure, not an uncaught exception", async () => {
    const stages: NamedStage[] = [
      {
        name: "load",
        run: async () => {
          throw new Error("disk exploded");
        },
      },
    ];
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({ stages, log: createLogger("test"), onOutcome: (o) => outcomes.push(o) });

    await expect(engine.trigger("test")).resolves.toBeUndefined();
    expect(outcomes[0]?.phase).toBe("error");
    expect(outcomes[0]?.lastError?.message).toBe("disk exploded");
  });

  it("reports phase=degraded (with the reason) when every stage succeeds but a stage flags ctx.degraded (T4.6)", async () => {
    const stages: NamedStage[] = [
      loadInitialized,
      {
        name: "renewal",
        run: async (ctx) => {
          ctx.degraded = true;
          ctx.degradedReason = { stage: "renewal", message: "cert 'wildcard' has fewer than 7 days remaining" };
          return { ok: true };
        },
      },
    ];
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({ stages, log: createLogger("test"), onOutcome: (o) => outcomes.push(o) });

    await engine.trigger("test");

    expect(outcomes[0]?.phase).toBe("degraded");
    expect(outcomes[0]?.lastError).toEqual({ stage: "renewal", message: "cert 'wildcard' has fewer than 7 days remaining" });
  });

  it("a stage failure still reports phase=error even if an earlier stage set ctx.degraded", async () => {
    const stages: NamedStage[] = [
      {
        name: "renewal",
        run: async (ctx) => {
          ctx.degraded = true;
          return { ok: true };
        },
      },
      { name: "execute", run: async () => ({ ok: false, error: { stage: "execute", message: "docker unreachable" } }) },
    ];
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({ stages, log: createLogger("test"), onOutcome: (o) => outcomes.push(o) });

    await engine.trigger("test");

    expect(outcomes[0]?.phase).toBe("error");
  });

  it("coalesces a burst of triggers arriving while a reconcile is in flight into exactly one extra run", async () => {
    const gate = deferred<void>();
    let entries = 0;
    const stages: NamedStage[] = [
      {
        name: "slow",
        run: async () => {
          entries += 1;
          if (entries === 1) await gate.promise; // first run blocks until we release it
          return { ok: true };
        },
      },
    ];
    const engine = new ReconcileEngine({ stages, log: createLogger("test") });

    const first = engine.trigger("a");
    // Burst of triggers while the first run is still blocked mid-flight.
    engine.trigger("b");
    engine.trigger("c");
    engine.trigger("d");
    engine.trigger("e");

    gate.resolve();
    await first;

    // One run for the initial trigger, one coalesced run for the whole
    // burst that arrived while it was in flight -- not one run per trigger.
    expect(engine.getRunCount()).toBe(2);
  });

  it("runs are strictly serialized: a second burst after the first fully completes starts a fresh run", async () => {
    const stages: NamedStage[] = [{ name: "fast", run: async () => ({ ok: true }) }];
    const engine = new ReconcileEngine({ stages, log: createLogger("test") });

    await engine.trigger("a");
    await engine.trigger("b");

    expect(engine.getRunCount()).toBe(2);
  });

  it("reports phase=pending-init -- not live -- for a successful run with no framework document (pre-init)", async () => {
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({
      stages: [{ name: "load", run: async () => ({ ok: true }) }],
      log: createLogger("test"),
      onOutcome: (o) => outcomes.push(o),
    });
    await engine.trigger("boot");
    expect(outcomes[0]?.phase).toBe("pending-init");
  });

  it("reports runCount, timing, and every trigger coalesced into the run", async () => {
    const gate = deferred<void>();
    let runs = 0;
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({
      stages: [
        {
          name: "load",
          run: async (ctx) => {
            runs += 1;
            if (runs === 1) await gate.promise;
            return loadInitialized.run(ctx);
          },
        },
      ],
      log: createLogger("test"),
      onOutcome: (o) => outcomes.push(o),
    });
    const first = engine.trigger("boot");
    void engine.trigger("timer");
    void engine.trigger("nudge");
    gate.resolve();
    await first;

    expect(outcomes.map((o) => [o.runCount, o.triggers])).toEqual([
      [1, ["boot"]],
      [2, ["timer", "nudge"]],
    ]);
    expect(Date.parse(outcomes[1]!.completedAt)).toBeGreaterThanOrEqual(Date.parse(outcomes[1]!.startedAt));
  });

  it("a fatal failure skips the remaining stages EXCEPT finally ones (OBSERVE always rewrites status)", async () => {
    const order: string[] = [];
    const engine = new ReconcileEngine({
      stages: [
        loadInitialized,
        { name: "plan", run: async () => (order.push("plan"), { ok: false, error: { stage: "plan", message: "pluginhost unreachable" } }) },
        { name: "execute", run: async () => (order.push("execute"), { ok: true }) },
        { name: "observe", finally: true, run: async () => (order.push("observe"), { ok: true }) },
      ],
      log: createLogger("test"),
    });
    const outcomes: ReconcileOutcome[] = [];
    (engine as unknown as { onOutcome: (o: ReconcileOutcome) => void }).onOutcome = (o) => outcomes.push(o);
    await engine.trigger("test");
    expect(order).toEqual(["plan", "observe"]);
    expect(outcomes[0]).toMatchObject({ phase: "error", lastError: { stage: "plan", message: "pluginhost unreachable" } });
    expect(Object.keys(outcomes[0]!.stageDurationsMs)).toEqual(["load", "plan", "observe"]);
  });

  it("failing services degrade the framework (with a summary) instead of failing it", async () => {
    const outcomes: ReconcileOutcome[] = [];
    const engine = new ReconcileEngine({
      stages: [
        loadInitialized,
        {
          name: "plan",
          run: async (ctx) => {
            recordServiceError(ctx, { serviceId: "jellyfin", stage: "plan", plugin: "deploy-docker", message: "boom" });
            return { ok: true };
          },
        },
      ],
      log: createLogger("test"),
      onOutcome: (o) => outcomes.push(o),
    });
    await engine.trigger("test");
    expect(outcomes[0]).toMatchObject({
      phase: "degraded",
      lastError: { stage: "services", message: "1 service(s) failing: jellyfin (plan: boom)" },
      serviceErrors: [{ serviceId: "jellyfin", stage: "plan", plugin: "deploy-docker", message: "boom" }],
    });
  });

  it("keeps recent outcomes, newest first", async () => {
    const engine = new ReconcileEngine({ stages: [loadInitialized], log: createLogger("test") });
    await engine.trigger("a");
    await engine.trigger("b");
    expect(engine.recentOutcomes().map((o) => o.triggers)).toEqual([["b"], ["a"]]);
    expect(engine.recentOutcomes(1)).toHaveLength(1);
  });
});
