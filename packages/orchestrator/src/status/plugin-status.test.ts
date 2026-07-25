import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginStatusDoc } from "@wanfw/core-schemas";
import { gcPluginStatuses, listPluginStatuses, readPluginStatus, writePluginStatus } from "./plugin-status.js";

describe("plugin status persistence (wanfw_status/plugins/<id>.json)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  function freshStatusDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "wanfw-pluginstatus-"));
    dirs.push(dir);
    return dir;
  }

  function doc(pluginId: string): PluginStatusDoc {
    return {
      pluginId,
      receivedAt: "2026-07-25T00:00:00.000Z",
      status: { type: "cert-issuer", phase: "working", currentStep: "order" },
    };
  }

  it("write then read/list round-trips", async () => {
    const statusDir = freshStatusDir();
    await writePluginStatus(statusDir, doc("cert-letsencrypt-dns01"));
    await writePluginStatus(statusDir, doc("deploy-docker"));

    expect(await readPluginStatus(statusDir, "cert-letsencrypt-dns01")).toEqual(doc("cert-letsencrypt-dns01"));
    const all = await listPluginStatuses(statusDir);
    expect(all.map((d) => d.pluginId)).toEqual(["cert-letsencrypt-dns01", "deploy-docker"]);
  });

  it("list returns [] for a status dir with no plugins subdir yet", async () => {
    expect(await listPluginStatuses(freshStatusDir())).toEqual([]);
  });

  it("read returns undefined for an unknown plugin", async () => {
    expect(await readPluginStatus(freshStatusDir(), "nope")).toBeUndefined();
  });

  it("list skips a corrupt JSON file instead of failing the whole listing", async () => {
    const statusDir = freshStatusDir();
    await writePluginStatus(statusDir, doc("good-plugin"));
    writeFileSync(join(statusDir, "plugins", "bad-plugin.json"), "{not json");

    const all = await listPluginStatuses(statusDir);
    expect(all.map((d) => d.pluginId)).toEqual(["good-plugin"]);
  });

  it("gc removes docs for plugins no longer trusted and keeps the rest", async () => {
    const statusDir = freshStatusDir();
    await writePluginStatus(statusDir, doc("still-trusted"));
    await writePluginStatus(statusDir, doc("untrusted-now"));

    await gcPluginStatuses(statusDir, new Set(["still-trusted"]));

    const all = await listPluginStatuses(statusDir);
    expect(all.map((d) => d.pluginId)).toEqual(["still-trusted"]);
  });

  it("gc tolerates a missing plugins dir", async () => {
    await expect(gcPluginStatuses(freshStatusDir(), new Set())).resolves.toBeUndefined();
  });

  it("gc ignores non-json files", async () => {
    const statusDir = freshStatusDir();
    mkdirSync(join(statusDir, "plugins"), { recursive: true });
    writeFileSync(join(statusDir, "plugins", "README.txt"), "not a status doc");

    await gcPluginStatuses(statusDir, new Set());
    expect(await listPluginStatuses(statusDir)).toEqual([]);
  });
});
