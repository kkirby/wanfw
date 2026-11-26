import { describe, expect, it } from "vitest";
import { DEFAULT_INVOKE_LIMITS, limitsForTask, rpcTimeoutFor } from "./limits.js";

describe("plugin invocation limits", () => {
  it("defaults every task to the shared floor", () => {
    expect(limitsForTask("deploy.plan")).toEqual(DEFAULT_INVOKE_LIMITS);
  });

  it("gives cert.ensure a wall clock long enough for real DNS propagation (it used to be killed at 30s, mid-issuance)", () => {
    const limits = limitsForTask("cert.ensure");
    expect(limits.wallMs).toBe(15 * 60_000);
    expect(limits.memMb).toBe(DEFAULT_INVOKE_LIMITS.memMb);
  });

  it("applies only the overrides actually given", () => {
    expect(limitsForTask("cert.ensure", { wallMs: 5_000 })).toEqual({ ...limitsForTask("cert.ensure"), wallMs: 5_000 });
    expect(limitsForTask("x", { wallMs: undefined })).toEqual(DEFAULT_INVOKE_LIMITS);
  });

  it("waits on the pluginhost a little longer than the child's own wall clock", () => {
    expect(rpcTimeoutFor({ wallMs: 1000, memMb: 1, cpuSeconds: 1 })).toBeGreaterThan(1000);
  });
});
