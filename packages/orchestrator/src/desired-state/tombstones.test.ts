import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTombstones, shouldRemoveOrphanVolume, TOMBSTONE_TTL_MS } from "./tombstones.js";

describe("delete-with-volumes tombstones", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it("reads live tombstones and ignores expired, malformed, or unparsable ones", async () => {
    const desiredDir = await mkdtemp(join(tmpdir(), "wanfw-tombstones-"));
    dirs.push(desiredDir);
    await mkdir(join(desiredDir, "tombstones"));
    const now = new Date("2026-06-01T00:00:00Z");
    await writeFile(join(desiredDir, "tombstones", "a.json"), JSON.stringify({ serviceId: "a", removeVolumes: true, at: "2026-05-31T00:00:00Z" }));
    await writeFile(join(desiredDir, "tombstones", "old.json"), JSON.stringify({ serviceId: "old", removeVolumes: true, at: new Date(now.getTime() - TOMBSTONE_TTL_MS - 1).toISOString() }));
    await writeFile(join(desiredDir, "tombstones", "bad.json"), JSON.stringify({ removeVolumes: true }));
    await writeFile(join(desiredDir, "tombstones", "junk.json"), "{nope");
    const tombstones = await readTombstones(desiredDir, now);
    expect([...tombstones.keys()]).toEqual(["a"]);
  });

  it("a missing tombstones directory is just 'no tombstones'", async () => {
    expect((await readTombstones(join(tmpdir(), "definitely-not-here-wanfw"))).size).toBe(0);
  });

  it("removes an orphan volume only when opted in at creation, or covered by a tombstone it predates", () => {
    const tombstone = { serviceId: "s", removeVolumes: true, at: "2026-05-01T00:00:00Z" };
    expect(shouldRemoveOrphanVolume({ labels: { "wanfw.removeVolumesOnDelete": "true" } }, undefined)).toBe(true);
    expect(shouldRemoveOrphanVolume({ labels: {} }, undefined)).toBe(false);
    expect(shouldRemoveOrphanVolume({ labels: {}, createdAt: "2026-04-01T00:00:00Z" }, tombstone)).toBe(true);
    expect(shouldRemoveOrphanVolume({ labels: {}, createdAt: "2026-06-01T00:00:00Z" }, tombstone)).toBe(false); // newer than the delete
    expect(shouldRemoveOrphanVolume({ labels: {} }, tombstone)).toBe(false); // can't prove it predates the delete
    expect(shouldRemoveOrphanVolume({ labels: {}, createdAt: "2026-04-01T00:00:00Z" }, { ...tombstone, removeVolumes: false })).toBe(false);
  });
});
