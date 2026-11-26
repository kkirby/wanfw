import { createHash } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import { atomicWriteFile } from "@wanfw/core-schemas";
import type { DockerClient } from "./docker-client.js";

const MANAGED_PROXY_CONTAINER = "wanfw-proxy";

export interface AppliedProxyConfig {
  /** sha256 of the config content last successfully reloaded. */
  hash: string;
  /** The proxy container it was reloaded into (a recreated proxy needs it applied again). */
  containerId: string;
}

export interface ProxyConfigDeps {
  docker: DockerClient;
  proxycfgDir: string;
  /** Where the last SUCCESSFUL apply is remembered (StateStore meta in production). */
  lastApplied: { get(): AppliedProxyConfig | undefined; set(value: AppliedProxyConfig): void };
}

/** The `caddy validate` command for a candidate file, derived from the plugin's own reload command (`caddy reload --config <path>`). */
function validateCommandFor(reloadCmd: string[], candidateName: string): string[] | undefined {
  if (reloadCmd[0] !== "caddy") return undefined;
  const configFlag = reloadCmd.indexOf("--config");
  const configPath = configFlag >= 0 ? reloadCmd[configFlag + 1] : undefined;
  if (!configPath) return undefined;
  return ["caddy", "validate", "--config", posix.join(posix.dirname(configPath), candidateName), "--adapter", "caddyfile"];
}

/**
 * Writes the rendered proxy config and reloads the proxy -- only when
 * something actually changed, and only after the proxy itself accepted the
 * new config.
 *
 * - No-op when the content matches the last SUCCESSFUL apply into this same
 *   proxy container and the file on disk still holds it. It used to write
 *   and `docker exec caddy reload` on every reconcile, every minute.
 *   Comparing against the last success (not the file) matters: a failed
 *   reload used to leave its config on disk, so a file comparison would
 *   skip it forever -- and a proxy restart would then load it and fail.
 * - The candidate is checked with `caddy validate` (as a separate file the
 *   proxy can see) before it replaces the live config, so a bad route can
 *   fail this run without ever reaching the file Caddy loads at startup.
 */
export async function applyProxyConfig(
  deps: ProxyConfigDeps,
  filename: string,
  content: string,
  reloadCmd: string[],
): Promise<{ changed: boolean; detail: string }> {
  const proxy = await deps.docker.findManagedContainerByName(MANAGED_PROXY_CONTAINER);
  if (!proxy) throw new Error("the proxy container doesn't exist; can't apply its config");

  const hash = createHash("sha256").update(content, "utf8").digest("hex");
  const livePath = join(deps.proxycfgDir, filename);
  const onDisk = await readFile(livePath, "utf8").catch(() => undefined);
  const last = deps.lastApplied.get();
  if (last?.hash === hash && last.containerId === proxy.id && onDisk === content) {
    return { changed: false, detail: "unchanged" };
  }

  const candidateName = `.${filename}.next`;
  const candidatePath = join(deps.proxycfgDir, candidateName);
  await atomicWriteFile(candidatePath, content);
  const validateCmd = validateCommandFor(reloadCmd, candidateName);
  if (validateCmd) {
    const validation = await deps.docker.exec(MANAGED_PROXY_CONTAINER, validateCmd);
    if (validation.exitCode !== 0) {
      await rm(candidatePath, { force: true });
      throw new Error(`the proxy rejected the new config (the running config is unchanged): ${validation.output.trim()}`);
    }
  }
  await rename(candidatePath, livePath);

  const result = await deps.docker.exec(MANAGED_PROXY_CONTAINER, reloadCmd);
  if (result.exitCode !== 0) {
    throw new Error(`proxy reload failed (exit ${result.exitCode}): ${result.output}`);
  }
  deps.lastApplied.set({ hash, containerId: proxy.id });
  return { changed: true, detail: result.output || "reloaded" };
}

/** Unconditional write + reload; kept for callers that need to force it. */
export async function writeProxyConfigAndReload(
  docker: DockerClient,
  proxycfgDir: string,
  filename: string,
  content: string,
  reloadCmd: string[],
): Promise<{ wrote: boolean; reloaded: boolean; output: string }> {
  await atomicWriteFile(join(proxycfgDir, filename), content);
  const result = await docker.exec(MANAGED_PROXY_CONTAINER, reloadCmd);
  if (result.exitCode !== 0) {
    throw new Error(`proxy reload failed (exit ${result.exitCode}): ${result.output}`);
  }
  return { wrote: true, reloaded: true, output: result.output };
}

export { MANAGED_PROXY_CONTAINER };
