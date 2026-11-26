import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeDockerClient } from "./fake-docker-client.js";
import { ensureContainer, ensureNetwork } from "./ensure.js";
import { applyProxyConfig, type AppliedProxyConfig } from "./proxy.js";

const RELOAD = ["caddy", "reload", "--config", "/etc/caddy/Caddyfile"];

describe("applyProxyConfig -- validated, change-only proxy reloads", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function setup() {
    const proxycfgDir = await mkdtemp(join(tmpdir(), "wanfw-proxycfg-"));
    dirs.push(proxycfgDir);
    const docker = new FakeDockerClient();
    await ensureNetwork(docker, "wanfw_exposure", { plan: "p", core: true });
    await ensureContainer(docker, "wanfw-proxy", { image: "caddy", networks: ["wanfw_exposure"] }, { plan: "p", core: true });
    let applied: AppliedProxyConfig | undefined;
    const deps = { docker, proxycfgDir, lastApplied: { get: () => applied, set: (v: AppliedProxyConfig) => (applied = v) } };
    return { docker, proxycfgDir, deps, applied: () => applied };
  }

  it("validates the candidate with `caddy validate`, swaps it in, reloads, and remembers the success", async () => {
    const { docker, proxycfgDir, deps, applied } = await setup();
    const result = await applyProxyConfig(deps, "Caddyfile", "a.example.tld {\n}\n", RELOAD);
    expect(result.changed).toBe(true);
    expect(docker.execCalls.map((c) => c.cmd)).toEqual([
      ["caddy", "validate", "--config", "/etc/caddy/.Caddyfile.next", "--adapter", "caddyfile"],
      RELOAD,
    ]);
    expect(await readFile(join(proxycfgDir, "Caddyfile"), "utf8")).toBe("a.example.tld {\n}\n");
    expect(await readdir(proxycfgDir)).toEqual(["Caddyfile"]); // no leftover candidate
    expect(applied()?.containerId).toBe(docker.containers.get("wanfw-proxy")!.id);
  });

  it("does nothing at all when the config is unchanged since the last successful apply (it used to reload every minute)", async () => {
    const { docker, deps } = await setup();
    await applyProxyConfig(deps, "Caddyfile", "x\n", RELOAD);
    docker.execCalls = [];
    expect(await applyProxyConfig(deps, "Caddyfile", "x\n", RELOAD)).toEqual({ changed: false, detail: "unchanged" });
    expect(docker.execCalls).toEqual([]);
  });

  it("re-applies into a recreated proxy container even if the content didn't change", async () => {
    const { docker, deps } = await setup();
    await applyProxyConfig(deps, "Caddyfile", "x\n", RELOAD);
    await docker.removeContainer(docker.containers.get("wanfw-proxy")!.id);
    await ensureContainer(docker, "wanfw-proxy", { image: "caddy", networks: ["wanfw_exposure"] }, { plan: "p2", core: true });
    expect((await applyProxyConfig(deps, "Caddyfile", "x\n", RELOAD)).changed).toBe(true);
  });

  it("a config the proxy rejects never replaces the live one, and isn't remembered as applied", async () => {
    const { docker, proxycfgDir, deps, applied } = await setup();
    await writeFile(join(proxycfgDir, "Caddyfile"), "good\n");
    docker.execHandler = (_c, cmd) => (cmd[1] === "validate" ? { exitCode: 1, output: "Error: adapting config: unrecognized directive" } : { exitCode: 0, output: "ok" });

    await expect(applyProxyConfig(deps, "Caddyfile", "bad\n", RELOAD)).rejects.toThrow(/rejected the new config.*unrecognized directive/);
    expect(await readFile(join(proxycfgDir, "Caddyfile"), "utf8")).toBe("good\n");
    expect(await readdir(proxycfgDir)).toEqual(["Caddyfile"]);
    expect(applied()).toBeUndefined();
    expect(docker.execCalls.some((c) => c.cmd[1] === "reload")).toBe(false);
  });

  it("a failed reload is retried next time (the last success, not the file on disk, decides)", async () => {
    const { docker, deps } = await setup();
    docker.execHandler = (_c, cmd) => (cmd[1] === "reload" ? { exitCode: 1, output: "connection refused" } : { exitCode: 0, output: "ok" });
    await expect(applyProxyConfig(deps, "Caddyfile", "x\n", RELOAD)).rejects.toThrow(/reload failed/);

    docker.execHandler = undefined;
    expect((await applyProxyConfig(deps, "Caddyfile", "x\n", RELOAD)).changed).toBe(true);
  });
});
