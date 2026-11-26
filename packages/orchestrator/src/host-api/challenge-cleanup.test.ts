import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../state-store/store.js";
import { cleanupChallengeRecords } from "./challenge-cleanup.js";
import { buildHostApiDispatcher, createKeyedMutex } from "./dispatcher.js";
import { createLogger } from "../logger.js";

describe("DNS-01 challenge record tracking + cleanup", () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];
  afterEach(() => {
    stores.splice(0).forEach((s) => s.close());
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  function freshStore(): StateStore {
    const dir = mkdtempSync(join(tmpdir(), "wanfw-challenges-"));
    dirs.push(dir);
    const store = new StateStore(join(dir, "state.sqlite3"));
    stores.push(store);
    return store;
  }

  it("the DNS broker remembers _acme-challenge TXT records it set, and forgets them when deleted", async () => {
    const store = freshStore();
    store.insertGrant({ plugin_id: "cert-letsencrypt-dns01", cap: "dns.record.write", scope_json: JSON.stringify({ zones: ["example.tld"] }), sig: "s", created_at: "t" });
    const dir = mkdtempSync(join(tmpdir(), "wanfw-challenges-d-"));
    dirs.push(dir);
    const dispatch = buildHostApiDispatcher({
      store,
      log: createLogger("test"),
      secretsDir: dir,
      certsDir: dir,
      bundlesDir: dir,
      rolesHolder: { roles: { dnsProvider: "dns-namecheap" } },
      pluginInvoker: async () => ({ ok: true, result: {} }),
    });
    const call = (method: string, record: Record<string, string>) =>
      dispatch({ invocationId: "i", pluginId: "cert-letsencrypt-dns01", method, args: { zone: "example.tld", record } });

    await call("dns.setRecord", { type: "TXT", name: "_acme-challenge.a.example.tld", value: "tok" });
    await call("dns.setRecord", { type: "A", name: "a.example.tld", value: "1.2.3.4" }); // not a challenge: not tracked
    expect(store.listChallengeRecords().map((r) => [r.name, r.value])).toEqual([["_acme-challenge.a.example.tld", "tok"]]);
    await call("dns.deleteRecord", { type: "TXT", name: "_acme-challenge.a.example.tld", value: "tok" });
    expect(store.listChallengeRecords()).toEqual([]);
  });

  it("cleanup deletes records left by the attempt that just ran and abandoned old ones, but not another attempt's fresh record", async () => {
    const store = freshStore();
    const deletes: unknown[] = [];
    const now = new Date("2026-07-01T12:00:00Z");
    // insert with controlled timestamps
    const insert = (name: string, setAt: string) =>
      store.db
        .prepare("INSERT INTO dns_challenge_records (zone, name, value, plugin_id, set_at) VALUES (?, ?, ?, ?, ?)")
        .run("example.tld", name, `v-${name}`, "cert-letsencrypt-dns01", setAt);
    insert("_acme-challenge.just-now", "2026-07-01T11:59:00Z"); // set during the attempt that started 11:58
    insert("_acme-challenge.abandoned", "2026-07-01T09:00:00Z"); // >1h old
    insert("_acme-challenge.other", "2026-07-01T11:30:00Z"); // another recent attempt -- leave it

    const removed = await cleanupChallengeRecords(
      {
        store,
        pluginInvoker: async (_p, _t, input) => (deletes.push(input), { ok: true, result: {} }),
        rolesHolder: { roles: { dnsProvider: "dns-namecheap" } },
        zoneLock: createKeyedMutex(),
        now: () => now,
      },
      "2026-07-01T11:58:00Z",
    );
    expect(removed).toBe(2);
    expect(deletes.map((d) => (d as { record: { name: string } }).record.name).sort()).toEqual(["_acme-challenge.abandoned", "_acme-challenge.just-now"]);
    expect(store.listChallengeRecords().map((r) => r.name)).toEqual(["_acme-challenge.other"]);
  });
});
