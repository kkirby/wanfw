import { describe, expect, it } from "vitest";
import { createLogger } from "../logger.js";
import { RenewalJob, UNREFERENCED_CERT_TTL_MS, type RenewalJobDeps, type StoredCertMeta } from "./job.js";
import { deriveCertRequirements } from "../certs/requirements.js";
import type { RenewalState } from "./scheduler.js";
import type { PluginInvoker } from "../reconciler/plan-stage.js";

const NOW = new Date("2026-07-01T00:00:00Z");

function harness(options: {
  hostnames?: string[];
  mode?: string;
  stored?: Record<string, StoredCertMeta>;
  states?: Record<string, RenewalState>;
  served?: string[];
  issuer?: string | null;
  invoke?: PluginInvoker;
  now?: () => Date;
}) {
  const stored: Record<string, StoredCertMeta> = { ...(options.stored ?? {}) };
  const states: Record<string, RenewalState> = { ...(options.states ?? {}) };
  const calls: Array<{ task: string; input: unknown }> = [];
  const issued: string[] = [];
  const removed: string[] = [];
  const cleanups: string[] = [];
  let clock = options.now ?? (() => NOW);
  const requirements = deriveCertRequirements(
    "example.tld",
    options.mode ?? "per-service",
    (options.hostnames ?? ["a.example.tld", "b.example.tld"]).map((hostname) => ({ serviceId: hostname.split(".")[0]!, hostname })),
  );
  const deps: RenewalJobDeps = {
    invokePlugin:
      options.invoke ??
      (async (pluginId, task, input) => {
        calls.push({ task, input });
        const { certName, names } = input as { certName: string; names: string[] };
        stored[certName] = { storedAt: clock().toISOString(), names, notAfter: new Date(clock().getTime() + 90 * 86_400_000).toISOString() };
        return { ok: true, result: {} };
      }),
    rolesHolder: { roles: options.issuer === null ? {} : { certIssuer: options.issuer ?? "cert-letsencrypt-dns01" } },
    requirementsHolder: { current: requirements, servedCertNames: options.served ?? [] },
    readCertMeta: (name) => stored[name],
    listCertNames: () => Object.keys(stored),
    readRenewalState: (name) => states[name] ?? { consecutiveFailures: 0 },
    writeRenewalState: (name, state) => {
      states[name] = state;
    },
    removeCert: (name) => {
      delete stored[name];
      removed.push(name);
    },
    onCertIssued: () => issued.push("x"),
    cleanupChallengeRecords: async (since) => (cleanups.push(since), 0),
    log: createLogger("test"),
    now: () => clock(),
    minSpacingMs: 120_000,
  };
  return {
    job: new RenewalJob(deps),
    stored,
    states,
    calls,
    issued,
    removed,
    cleanups,
    setClock: (fn: () => Date) => (clock = fn),
  };
}

describe("RenewalJob -- issuance off the reconcile path, one cert at a time", () => {
  it("issues at most one cert per tick, spaced at least minSpacingMs apart, and tells the engine", async () => {
    const h = harness({});
    expect((await h.job.tick()).attempted).toEqual({ certName: "svc-a", ok: true, reason: "uncovered" });
    expect(h.calls).toEqual([{ task: "cert.ensure", input: { certName: "svc-a", names: ["a.example.tld"], zone: "example.tld" } }]);
    expect(h.issued).toHaveLength(1);
    expect(h.cleanups).toEqual([NOW.toISOString()]);

    expect((await h.job.tick()).skipped).toBe("spacing"); // svc-b is due, but not this soon
    h.setClock(() => new Date(NOW.getTime() + 121_000));
    expect((await h.job.tick()).attempted?.certName).toBe("svc-b");
    expect((await h.job.tick()).skipped).toBe("nothing-due"); // both covered now
  });

  it("records a failure with its real error and backs off; a later success clears it", async () => {
    let fail = true;
    const h = harness({
      hostnames: ["a.example.tld"],
      invoke: async () => (fail ? { ok: false, error: { code: "invoke_error", message: "DNS provider rejected the change" } } : { ok: true, result: {} }),
    });
    await h.job.tick();
    expect(h.states["svc-a"]).toMatchObject({ consecutiveFailures: 1, lastError: { message: "DNS provider rejected the change" } });
    expect(h.issued).toHaveLength(0);

    h.setClock(() => new Date(NOW.getTime() + 10 * 60_000)); // past spacing, but inside the 1h backoff
    expect((await h.job.tick()).skipped).toBe("nothing-due");

    fail = false;
    h.setClock(() => new Date(NOW.getTime() + 61 * 60_000));
    expect((await h.job.tick()).attempted).toMatchObject({ certName: "svc-a", ok: true });
    expect(h.states["svc-a"]).toMatchObject({ consecutiveFailures: 0 });
  });

  it("pauses all issuance while several different certs are failing (circuit breaker), and says why", async () => {
    const failing = (msg: string): RenewalState => ({ consecutiveFailures: 1, lastAttemptAt: new Date(NOW.getTime() - 3600_000 * 2).toISOString(), lastError: { code: "e", message: msg } });
    const h = harness({
      hostnames: ["a.example.tld", "b.example.tld", "c.example.tld", "d.example.tld"],
      states: { "svc-a": failing("Namecheap API refused the request"), "svc-b": failing("x"), "svc-c": failing("y") },
    });
    expect((await h.job.tick()).skipped).toBe("circuit-breaker");
    expect(h.calls).toHaveLength(0);
    expect(h.job.degradedReason()?.message).toMatch(/issuance paused: 3 certificates are failing.*Namecheap API refused/);
  });

  it("never renews or keeps a cert nothing requires or serves: marks it, then deletes it after the TTL -- but never while it's serving a route", async () => {
    const legacy = { storedAt: "2026-05-01T00:00:00Z", names: ["a.example.tld", "b.example.tld"] };
    const h = harness({ hostnames: [], stored: { wildcard: legacy, "svc-gone": legacy }, served: ["wildcard"] });
    await h.job.tick();
    expect(h.states["svc-gone"]?.unreferencedSince).toBe(NOW.toISOString());
    expect(h.states.wildcard?.unreferencedSince).toBeUndefined(); // still serving (fallback)

    h.setClock(() => new Date(NOW.getTime() + UNREFERENCED_CERT_TTL_MS + 1));
    const result = await h.job.tick();
    expect(result.removed).toEqual(["svc-gone"]);
    expect(h.stored.wildcard).toBeDefined();
    expect(h.calls).toHaveLength(0); // neither was ever renewed
  });

  it("clears stale failure counts once a matching cert appears that was issued after them (out-of-band issuance)", async () => {
    const h = harness({
      hostnames: ["a.example.tld"],
      stored: { "svc-a": { storedAt: "2026-06-30T12:00:00Z", names: ["a.example.tld"], notAfter: "2026-09-28T12:00:00Z" } },
      states: { "svc-a": { consecutiveFailures: 4, lastAttemptAt: "2026-06-30T00:00:00Z", lastError: { code: "e", message: "old" } } },
    });
    await h.job.tick();
    expect(h.states["svc-a"]).toMatchObject({ consecutiveFailures: 0, lastSuccessAt: "2026-06-30T12:00:00Z" });
    expect(h.states["svc-a"]?.lastError).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  it("wildcard mode issues the one *.domain cert (not one per service)", async () => {
    const h = harness({ mode: "wildcard", hostnames: ["a.example.tld", "b.example.tld"] });
    await h.job.tick();
    expect(h.calls.map((c) => (c.input as { certName: string }).certName)).toEqual(["wildcard.example.tld"]);
    h.setClock(() => new Date(NOW.getTime() + 300_000));
    expect((await h.job.tick()).skipped).toBe("nothing-due");
  });

  it("does nothing without a bound cert issuer", async () => {
    const h = harness({ issuer: null });
    expect((await h.job.tick()).skipped).toBe("no-issuer");
  });
});
