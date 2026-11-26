import "server-only";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "@wanfw/core-schemas";
import { orchRequest } from "./orch";

// The only place in this codebase that writes into wanfw_desired -- tier1
// is explicitly the one component allowed to (the orchestrator never does,
// invariant #10). Every write is followed by POST /nudge so the reconciler
// picks it up immediately rather than waiting for the poll fallback.
const DESIRED_DIR = process.env.WANFW_DESIRED_DIR ?? "/data/desired";

export interface ServiceEnvelope {
  kind: "Service";
  schemaVersion: number;
  metadata: { id: string; displayName?: string };
  spec: Record<string, unknown>;
}

/** Service ids are DNS-label-shaped; anything else (e.g. `../x`) is refused before it can become a path. */
export const SERVICE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function assertServiceId(id: string): void {
  if (!SERVICE_ID_RE.test(id)) throw new Error(`invalid service id '${id}'`);
}

function serviceDocPath(id: string): string {
  assertServiceId(id);
  return join(DESIRED_DIR, "services", `${id}.json`);
}

function tombstonePath(id: string): string {
  assertServiceId(id);
  return join(DESIRED_DIR, "tombstones", `${id}.json`);
}

/**
 * Asks the orchestrator to reconcile now. Best-effort: the write itself has
 * already succeeded (the watcher and the 60s timer pick it up anyway), so a
 * failed nudge must not turn a successful save into an error.
 */
async function nudge(): Promise<void> {
  try {
    await orchRequest("POST", "/nudge");
  } catch {
    // the orchestrator will see the change on its own
  }
}

/** Tombstones older than this are ignored by the orchestrator, so they're deleted here (its mount is read-only). */
const TOMBSTONE_TTL_MS = 7 * 24 * 3600_000;

async function pruneStaleTombstones(now = Date.now()): Promise<void> {
  const dir = join(DESIRED_DIR, "tombstones");
  const files = await readdir(dir).catch(() => [] as string[]);
  for (const file of files) {
    try {
      const { at } = JSON.parse(await readFile(join(dir, file), "utf8")) as { at?: string };
      if (!at || now - Date.parse(at) > TOMBSTONE_TTL_MS) await rm(join(dir, file), { force: true });
    } catch {
      await rm(join(dir, file), { force: true });
    }
  }
}

export async function listServiceIds(): Promise<string[]> {
  try {
    const files = await readdir(join(DESIRED_DIR, "services"));
    return files.filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
  } catch {
    return [];
  }
}

export async function readServiceDoc(id: string): Promise<ServiceEnvelope | undefined> {
  try {
    const raw = await readFile(serviceDocPath(id), "utf8");
    return JSON.parse(raw) as ServiceEnvelope;
  } catch {
    return undefined;
  }
}

/** Atomic write to wanfw_desired/services/<id>.json (§5.6 write-back), followed by a nudge so the reconciler picks it up immediately. */
export async function writeServiceDoc(id: string, spec: Record<string, unknown>, displayName?: string): Promise<void> {
  const envelope: ServiceEnvelope = {
    kind: "Service",
    schemaVersion: 1,
    metadata: displayName ? { id, displayName } : { id },
    spec,
  };
  await atomicWriteFile(serviceDocPath(id), JSON.stringify(envelope, null, 2));
  // A service re-created under a deleted one's id must never inherit that
  // delete's "remove the volumes" instruction.
  await rm(tombstonePath(id), { force: true });
  await pruneStaleTombstones();
  await nudge();
}

/**
 * Deletes a service. With `removeVolumes`, first leaves a tombstone
 * (wanfw_desired/tombstones/<id>.json) telling the orchestrator's GC to
 * delete the service's volumes created up to now -- the service document
 * is gone after this, and volume labels can't be changed after creation,
 * so this is the only way the choice can reach the GC.
 */
export async function deleteServiceDoc(id: string, options: { removeVolumes?: boolean } = {}): Promise<void> {
  const docPath = serviceDocPath(id);
  if (options.removeVolumes) {
    await atomicWriteFile(tombstonePath(id), JSON.stringify({ serviceId: id, removeVolumes: true, at: new Date().toISOString() }, null, 2));
  }
  await rm(docPath, { force: true });
  await nudge();
}
