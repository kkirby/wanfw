import { describe, expect, it } from "vitest";
import {
  PLUGIN_STATUS_SCHEMAS,
  compilePluginStatusValidators,
  type PluginStatusReport,
} from "./plugin-status.js";
import type { PluginType } from "./manifest.js";

const ALL_TYPES = Object.keys(PLUGIN_STATUS_SCHEMAS) as PluginType[];

describe("plugin status schemas", () => {
  it("every schema declares the 2020-12 dialect", () => {
    for (const [name, schema] of Object.entries(PLUGIN_STATUS_SCHEMAS)) {
      expect((schema as { $schema?: string }).$schema, name).toBe("https://json-schema.org/draft/2020-12/schema");
    }
  });

  it("compiles all validators without throwing", () => {
    expect(() => compilePluginStatusValidators()).not.toThrow();
  });

  it("accepts a minimal valid report for every type", () => {
    const validators = compilePluginStatusValidators();
    for (const type of ALL_TYPES) {
      expect(validators[type]({ type, phase: "idle" }), type).toBe(true);
    }
  });

  it("rejects a report whose type const does not match the schema", () => {
    const validators = compilePluginStatusValidators();
    expect(validators["cert-issuer"]({ type: "deploy", phase: "idle" })).toBe(false);
  });

  it("rejects an unknown phase", () => {
    const validators = compilePluginStatusValidators();
    for (const type of ALL_TYPES) {
      expect(validators[type]({ type, phase: "exploding" }), type).toBe(false);
    }
  });

  it("rejects additional properties (blocks smuggling pluginId/receivedAt)", () => {
    const validators = compilePluginStatusValidators();
    for (const type of ALL_TYPES) {
      expect(validators[type]({ type, phase: "idle", pluginId: "evil" }), type).toBe(false);
      expect(validators[type]({ type, phase: "idle", receivedAt: "2026-01-01T00:00:00Z" }), type).toBe(false);
    }
  });

  it("rejects a malformed lastError", () => {
    const validators = compilePluginStatusValidators();
    expect(validators["cert-issuer"]({ type: "cert-issuer", phase: "error", lastError: { message: "no code" } })).toBe(
      false,
    );
    expect(
      validators["cert-issuer"]({
        type: "cert-issuer",
        phase: "error",
        lastError: { code: "acme-failed", message: "boom" },
      }),
    ).toBe(true);
  });

  it("accepts every cert-issuer step and rejects unknown steps", () => {
    const validators = compilePluginStatusValidators();
    const steps = [
      "account",
      "order",
      "authorization",
      "dns-publish",
      "dns-propagation",
      "challenge",
      "finalize",
      "download",
      "store",
    ];
    for (const currentStep of steps) {
      const report: PluginStatusReport = {
        type: "cert-issuer",
        phase: "working",
        currentStep: currentStep as never,
      };
      expect(validators["cert-issuer"](report), currentStep).toBe(true);
    }
    expect(validators["cert-issuer"]({ type: "cert-issuer", phase: "working", currentStep: "teleport" })).toBe(false);
  });

  it("accepts full per-type payloads", () => {
    const validators = compilePluginStatusValidators();
    expect(
      validators["cert-issuer"]({
        type: "cert-issuer",
        phase: "working",
        certName: "wildcard",
        currentStep: "dns-propagation",
        attemptStartedAt: "2026-07-25T00:00:00.000Z",
        message: "waited 90s / 600s",
      }),
    ).toBe(true);
    expect(
      validators["dns-provider"]({
        type: "dns-provider",
        phase: "ok",
        lastOperation: { action: "set", zone: "example.com", recordName: "_acme-challenge" },
      }),
    ).toBe(true);
    expect(validators["deploy"]({ type: "deploy", phase: "ok", lastPlanServiceId: "jellyfin" })).toBe(true);
    expect(validators["network-provider"]({ type: "network-provider", phase: "ok", mode: "macvlan" })).toBe(true);
    expect(validators["proxy-engine"]({ type: "proxy-engine", phase: "ok", lastReloadOk: true })).toBe(true);
  });
});
