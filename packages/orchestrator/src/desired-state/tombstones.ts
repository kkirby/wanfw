import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * `wanfw_desired/tombstones/<serviceId>.json`, written by tier1 when a
 * service is deleted with "also delete its volumes" -- the only way that
 * choice can reach OBSERVE's GC: the service document itself is gone by
 * then, and Docker volume labels can't be changed after creation (so the
 * old approach of re-saving the doc with removeVolumesOnDelete and
 * sleeping 500ms could never relabel an existing volume).
 *
 * A tombstone only applies to volumes created at or before its `at`, so a
 * service re-created under the same id never loses its new data, and it
 * is ignored once older than TOMBSTONE_TTL_MS (tier1 deletes stale ones;
 * the orchestrator's mount of wanfw_desired is read-only).
 */
export interface ServiceTombstone {
  serviceId: string;
  removeVolumes: boolean;
  at: string;
}

export const TOMBSTONE_TTL_MS = 7 * 24 * 3600_000;

export async function readTombstones(desiredDir: string, now: Date = new Date()): Promise<Map<string, ServiceTombstone>> {
  const dir = join(desiredDir, "tombstones");
  const tombstones = new Map<string, ServiceTombstone>();
  const files = await readdir(dir).catch(() => [] as string[]);
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const t = JSON.parse(await readFile(join(dir, file), "utf8")) as Partial<ServiceTombstone>;
      if (typeof t.serviceId !== "string" || typeof t.at !== "string" || Number.isNaN(Date.parse(t.at))) continue;
      if (now.getTime() - Date.parse(t.at) > TOMBSTONE_TTL_MS) continue;
      tombstones.set(t.serviceId, { serviceId: t.serviceId, removeVolumes: t.removeVolumes === true, at: t.at });
    } catch {
      // unreadable tombstone: ignore (the safe default keeps data)
    }
  }
  return tombstones;
}

/** Whether an orphaned volume of `serviceId` should be deleted: opted in at creation (label), or covered by a live tombstone that predates nothing newer than itself. */
export function shouldRemoveOrphanVolume(
  volume: { labels: Record<string, string>; createdAt?: string },
  tombstone: ServiceTombstone | undefined,
): boolean {
  if (volume.labels["wanfw.removeVolumesOnDelete"] === "true") return true;
  if (!tombstone?.removeVolumes) return false;
  if (!volume.createdAt) return false; // can't prove it predates the delete -- keep it
  return Date.parse(volume.createdAt) <= Date.parse(tombstone.at);
}
