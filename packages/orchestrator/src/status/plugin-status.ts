import { join } from "node:path";
import { readFile, readdir, rm } from "node:fs/promises";
import { atomicWriteFile, type PluginStatusDoc } from "@wanfw/core-schemas";

/**
 * Persistence for the status.report host API (per-plugin-type status
 * contract): one orchestrator-stamped document per plugin at
 * wanfw_status/plugins/<id>.json, same atomic-write + readdir/parse +
 * stale-file-GC lifecycle the observe stage already uses for
 * wanfw_status/services/<id>.json.
 */
function pluginsDir(statusDir: string): string {
  return join(statusDir, "plugins");
}

export async function writePluginStatus(statusDir: string, doc: PluginStatusDoc): Promise<void> {
  await atomicWriteFile(join(pluginsDir(statusDir), `${doc.pluginId}.json`), JSON.stringify(doc, null, 2));
}

export async function readPluginStatus(statusDir: string, pluginId: string): Promise<PluginStatusDoc | undefined> {
  try {
    const raw = await readFile(join(pluginsDir(statusDir), `${pluginId}.json`), "utf8");
    return JSON.parse(raw) as PluginStatusDoc;
  } catch {
    return undefined;
  }
}

export async function listPluginStatuses(statusDir: string): Promise<PluginStatusDoc[]> {
  try {
    const files = await readdir(pluginsDir(statusDir));
    const docs = await Promise.all(
      files
        .filter((f) => f.endsWith(".json"))
        .map(async (f) => {
          try {
            return JSON.parse(await readFile(join(pluginsDir(statusDir), f), "utf8")) as PluginStatusDoc;
          } catch {
            return undefined;
          }
        }),
    );
    return docs.filter((d): d is PluginStatusDoc => d !== undefined).sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  } catch {
    return [];
  }
}

/** Status docs for plugins no longer trusted are stale -- same projection-of-state lifecycle as the observe stage's service-status GC. */
export async function gcPluginStatuses(statusDir: string, trustedPluginIds: Set<string>): Promise<void> {
  const files = await readdir(pluginsDir(statusDir)).catch(() => [] as string[]);
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const pluginId = file.replace(/\.json$/, "");
    if (!trustedPluginIds.has(pluginId)) {
      await rm(join(pluginsDir(statusDir), file), { force: true });
    }
  }
}
