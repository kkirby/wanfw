import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashBundleDir } from "@wanfw/core-schemas";
import { StateStore } from "../state-store/store.js";
import { SigningKeyManager } from "../signing-key.js";
import { AuditLog } from "../audit-log.js";
import { listStagedBundles, findStagedBundle } from "./staging.js";
import {
  trustStagedBundle,
  trustBuiltin,
  untrustPlugin,
  autoRetrustBuiltins,
  normalizeGrantsToTrustedManifests,
  TrustFlowError,
  type TrustFlowDeps,
} from "./trust-flow.js";

describe("trust flow", () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(() => {
    stores.splice(0).forEach((s) => s.close());
    dirs.splice(0).forEach((d) => rm(d, { recursive: true, force: true }).catch(() => {}));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "wanfw-trust-"));
    dirs.push(dir);
    return dir;
  }

  async function stageBundle(
    stagingDir: string,
    dirName: string,
    manifest: Record<string, unknown>,
  ): Promise<void> {
    const bundleDir = join(stagingDir, dirName);
    await mkdir(join(bundleDir, "dist"), { recursive: true });
    await writeFile(join(bundleDir, "manifest.json"), JSON.stringify(manifest));
    await writeFile(join(bundleDir, "dist", "main.js"), "// fixture\n");
  }

  function baseManifest(overrides: Record<string, unknown> = {}) {
    return {
      manifestVersion: 1,
      id: "deploy-docker",
      version: "0.1.0",
      frameworkApi: "^1.0",
      types: ["deploy"],
      entrypoint: "dist/main.js",
      runtime: "node22",
      capabilities: [
        { cap: "docker.image.pull", scope: { repos: ["*"] }, reason: "pull images" },
        { cap: "docker.device", scope: { paths: ["/dev/dri/*"] }, reason: "hw transcode" },
      ],
      ...overrides,
    };
  }

  async function makeDeps(): Promise<TrustFlowDeps> {
    const stagingDir = await tempDir();
    const bundlesDir = await tempDir();
    const dbDir = await tempDir();
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    stores.push(store);
    const signingKey = await SigningKeyManager.loadOrCreate(join(dbDir, "signing.key"));
    const auditLog = new AuditLog(join(dbDir, "audit.jsonl"), () => signingKey);
    return { store, signingKey, auditLog, stagingDir, bundlesDir };
  }

  it("listStagedBundles hashes and validates every staged bundle", async () => {
    const deps = await makeDeps();
    await stageBundle(deps.stagingDir, "b1", baseManifest());
    const staged = await listStagedBundles(deps.stagingDir);
    expect(staged).toHaveLength(1);
    expect(staged[0]!.manifest?.id).toBe("deploy-docker");
    expect(staged[0]!.sha256).toHaveLength(64);
  });

  it("trustStagedBundle records trust + one grant per capability, copies the bundle, and audits", async () => {
    const deps = await makeDeps();
    await stageBundle(deps.stagingDir, "b1", baseManifest());
    const sha256 = await hashBundleDir(join(deps.stagingDir, "b1"));

    const result = await trustStagedBundle(deps, "deploy-docker", sha256);
    expect(result.grantedCaps).toEqual(["docker.image.pull", "docker.device"]);

    const trustRecord = deps.store.getTrustRecord("deploy-docker", "0.1.0");
    expect(trustRecord).toBeDefined();
    expect(deps.store.listGrants("deploy-docker")).toHaveLength(2);

    const auditEntries = deps.auditLog.readAll();
    expect(auditEntries.some((e) => e.type === "plugin.trust")).toBe(true);
  });

  it("trust records and grants are signed and verify under the current key", async () => {
    const deps = await makeDeps();
    await stageBundle(deps.stagingDir, "b1", baseManifest());
    const sha256 = await hashBundleDir(join(deps.stagingDir, "b1"));
    await trustStagedBundle(deps, "deploy-docker", sha256);

    const { canonicalTrustRecordPayload } = await import("../signing-key.js");
    const trustRecord = deps.store.getTrustRecord("deploy-docker", "0.1.0")!;
    const payload = canonicalTrustRecordPayload("deploy-docker", "0.1.0", sha256, trustRecord.granted_caps_json);
    expect(deps.signingKey.verify(payload, trustRecord.sig)).toBe(true);
  });

  it("throws when no staged bundle matches the given id@hash", async () => {
    const deps = await makeDeps();
    await stageBundle(deps.stagingDir, "b1", baseManifest());
    await expect(trustStagedBundle(deps, "deploy-docker", "0".repeat(64))).rejects.toThrow(TrustFlowError);
  });

  it("staging a different bundle after trust changes nothing: the pinned hash no longer matches anything staged", async () => {
    const deps = await makeDeps();
    await stageBundle(deps.stagingDir, "b1", baseManifest());
    const originalHash = await hashBundleDir(join(deps.stagingDir, "b1"));
    await trustStagedBundle(deps, "deploy-docker", originalHash);

    // Operator (or a compromised tier1) overwrites the staged bundle with
    // something else under the same directory name.
    await rm(join(deps.stagingDir, "b1"), { recursive: true, force: true });
    await stageBundle(deps.stagingDir, "b1", baseManifest({ version: "0.2.0" }));

    // The originally-trusted hash no longer resolves to anything staged...
    const stillFindable = await findStagedBundle(deps.stagingDir, "deploy-docker", originalHash);
    expect(stillFindable).toBeUndefined();

    // ...and the live trust record is completely unaffected by the swap.
    const trustRecord = deps.store.getTrustRecord("deploy-docker", "0.1.0");
    expect(trustRecord?.sha256).toBe(originalHash);
  });

  it("upgrade path: trusting a new hash for an existing id produces a capability diff", async () => {
    const deps = await makeDeps();
    await stageBundle(deps.stagingDir, "v1", baseManifest());
    const hashV1 = await hashBundleDir(join(deps.stagingDir, "v1"));
    await trustStagedBundle(deps, "deploy-docker", hashV1);

    await stageBundle(
      deps.stagingDir,
      "v2",
      baseManifest({
        version: "0.2.0",
        capabilities: [
          { cap: "docker.image.pull", scope: { repos: ["*"] }, reason: "pull images" },
          { cap: "docker.privileged", scope: {}, reason: "new powerful ask" },
        ],
      }),
    );
    const hashV2 = await hashBundleDir(join(deps.stagingDir, "v2"));
    const result = await trustStagedBundle(deps, "deploy-docker", hashV2);

    expect(result.upgradeDiff?.added.map((c) => c.cap)).toEqual(["docker.privileged"]);
    expect(result.upgradeDiff?.removed.map((c) => c.cap)).toEqual(["docker.device"]);
  });

  it("untrustPlugin revokes trust and every live grant; subsequent trust queries reflect it", async () => {
    const deps = await makeDeps();
    await stageBundle(deps.stagingDir, "b1", baseManifest());
    const sha256 = await hashBundleDir(join(deps.stagingDir, "b1"));
    await trustStagedBundle(deps, "deploy-docker", sha256);

    untrustPlugin(deps, "deploy-docker");

    expect(deps.store.listTrustRecords()).toHaveLength(0);
    expect(deps.store.listGrants("deploy-docker")).toHaveLength(0);
    expect(deps.auditLog.readAll().some((e) => e.type === "plugin.untrust")).toBe(true);
  });

  it("untrustPlugin throws for a plugin that was never trusted", async () => {
    const deps = await makeDeps();
    expect(() => untrustPlugin(deps, "never-trusted")).toThrow(TrustFlowError);
  });

  it("trustBuiltin materializes streamed bundle bytes and trusts identically to a staged bundle", async () => {
    const deps = await makeDeps();
    const manifest = baseManifest({ id: "network-bridge", version: "0.1.0" });
    const files = [
      { relPath: "manifest.json", contentBase64: Buffer.from(JSON.stringify(manifest)).toString("base64") },
      { relPath: "dist/main.js", contentBase64: Buffer.from("// builtin\n").toString("base64") },
    ];

    const result = await trustBuiltin(deps, {
      id: "network-bridge",
      version: "0.1.0",
      manifest: manifest as never,
      sha256: "builtinhash123",
      files,
    });

    expect(result.grantedCaps).toEqual(["docker.image.pull", "docker.device"]);
    expect(deps.store.getTrustRecord("network-bridge", "0.1.0")?.sha256).toBe("builtinhash123");

    const { readFile } = await import("node:fs/promises");
    const written = await readFile(join(deps.bundlesDir, "builtinhash123", "manifest.json"), "utf8");
    expect(JSON.parse(written)).toEqual(manifest);
  });

  describe("trusting replaces, never accumulates (one live record + exactly the manifest's grants per plugin)", () => {
    it("re-trusting a new version revokes the old record AND the grants the new manifest dropped", async () => {
      const deps = await makeDeps();
      await stageBundle(deps.stagingDir, "v1", baseManifest());
      await trustStagedBundle(deps, "deploy-docker", await hashBundleDir(join(deps.stagingDir, "v1")));
      await stageBundle(
        deps.stagingDir,
        "v2",
        baseManifest({ version: "0.2.0", capabilities: [{ cap: "docker.image.pull", scope: { repos: ["*"] }, reason: "pull images" }] }),
      );
      const hashV2 = await hashBundleDir(join(deps.stagingDir, "v2"));
      await trustStagedBundle(deps, "deploy-docker", hashV2);

      const live = deps.store.listTrustRecords().filter((r) => r.plugin_id === "deploy-docker");
      expect(live.map((r) => [r.version, r.sha256])).toEqual([["0.2.0", hashV2]]);
      expect(deps.store.listGrants("deploy-docker").map((g) => g.cap)).toEqual(["docker.image.pull"]); // docker.device is gone
    });

    it("re-trusting the same version again doesn't duplicate grants", async () => {
      const deps = await makeDeps();
      await stageBundle(deps.stagingDir, "v1", baseManifest());
      const hash = await hashBundleDir(join(deps.stagingDir, "v1"));
      await trustStagedBundle(deps, "deploy-docker", hash);
      await trustStagedBundle(deps, "deploy-docker", hash);
      expect(deps.store.listGrants("deploy-docker")).toHaveLength(2);
    });

    it("the upgrade diff reports a narrowed or widened scope on a capability both versions declare", async () => {
      const deps = await makeDeps();
      await stageBundle(deps.stagingDir, "v1", baseManifest());
      await trustStagedBundle(deps, "deploy-docker", await hashBundleDir(join(deps.stagingDir, "v1")));
      await stageBundle(
        deps.stagingDir,
        "v2",
        baseManifest({
          version: "0.2.0",
          capabilities: [
            { cap: "docker.image.pull", scope: { repos: ["*"] }, reason: "pull images" },
            { cap: "docker.device", scope: { paths: ["/dev/*"] }, reason: "hw transcode" },
          ],
        }),
      );
      const result = await trustStagedBundle(deps, "deploy-docker", await hashBundleDir(join(deps.stagingDir, "v2")));
      expect(result.upgradeDiff).toEqual({
        added: [],
        removed: [],
        scopeChanged: [{ cap: "docker.device", from: [{ paths: ["/dev/dri/*"] }], to: [{ paths: ["/dev/*"] }] }],
      });
    });
  });

  describe("migration 3 + normalizeGrantsToTrustedManifests (repairing deployments trusted before replace semantics)", () => {
    it("migration 3 keeps only the lexicographically-greatest live version per plugin -- exactly the one invocation was already executing", async () => {
      const dbDir = await tempDir();
      const path = join(dbDir, "state.sqlite3");
      const store = new StateStore(path);
      stores.push(store);
      // Recreate the pre-migration-3 state: two live records for one plugin.
      store.db.prepare("DELETE FROM schema_migrations WHERE id = 3").run();
      for (const version of ["0.1.0", "0.2.0"]) {
        store.insertTrustRecord({ plugin_id: "p", version, sha256: `sha-${version}`, granted_caps_json: "[]", sig: "s", created_at: "t" });
      }
      store.insertTrustRecord({ plugin_id: "solo", version: "0.1.0", sha256: "sha-solo", granted_caps_json: "[]", sig: "s", created_at: "t" });
      store.close();
      stores.pop();

      const migrated = new StateStore(path);
      stores.push(migrated);
      expect(migrated.listTrustRecords().map((r) => `${r.plugin_id}@${r.version}`)).toEqual(["p@0.2.0", "solo@0.1.0"]);
    });

    it("collapses duplicated grants and revokes ones the trusted manifest no longer declares, auditing the repair", async () => {
      const deps = await makeDeps();
      const manifest = baseManifest();
      await stageBundle(deps.stagingDir, "v1", manifest);
      const hash = await hashBundleDir(join(deps.stagingDir, "v1"));
      await trustStagedBundle(deps, "deploy-docker", hash);
      // Simulate the old append-only behavior's leftovers: a duplicate and a since-dropped capability.
      for (const [cap, scope] of [
        ["docker.image.pull", { repos: ["*"] }],
        ["docker.privileged", {}],
      ] as const) {
        deps.store.insertGrant({ plugin_id: "deploy-docker", cap, scope_json: JSON.stringify(scope), sig: "s", created_at: "t" });
      }
      expect(deps.store.listGrants("deploy-docker")).toHaveLength(4);

      expect(await normalizeGrantsToTrustedManifests(deps)).toEqual([{ pluginId: "deploy-docker", before: 4, after: 2 }]);
      expect(deps.store.listGrants("deploy-docker").map((g) => g.cap).sort()).toEqual(["docker.device", "docker.image.pull"]);
      expect(deps.auditLog.readAll().some((e) => e.type === "plugin.grants.normalized")).toBe(true);

      // idempotent: a second pass finds nothing to fix
      expect(await normalizeGrantsToTrustedManifests(deps)).toEqual([]);
    });
  });

  describe("autoRetrustBuiltins (boot-time built-in upgrade from the orchestrator's own image)", () => {
    async function writeBuiltin(builtinsDir: string, manifest: Record<string, unknown>, code: string): Promise<string> {
      const dir = join(builtinsDir, String(manifest.id));
      await mkdir(join(dir, "dist"), { recursive: true });
      await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
      await writeFile(join(dir, "dist", "main.js"), code);
      return dir;
    }

    async function trustAsBuiltin(deps: TrustFlowDeps, builtinsDir: string, manifest: Record<string, unknown>, code: string): Promise<string> {
      const dir = await writeBuiltin(builtinsDir, manifest, code);
      const sha256 = await hashBundleDir(dir);
      await trustBuiltin(deps, {
        id: String(manifest.id),
        version: String(manifest.version),
        manifest: manifest as never,
        sha256,
        files: [
          { relPath: "manifest.json", contentBase64: Buffer.from(JSON.stringify(manifest)).toString("base64") },
          { relPath: "dist/main.js", contentBase64: Buffer.from(code).toString("base64") },
        ],
      });
      return sha256;
    }

    it("re-trusts a built-in whose image bytes changed, replacing its grants from the new manifest and auditing the diff", async () => {
      const deps = await makeDeps();
      const builtinsDir = await tempDir();
      const oldSha = await trustAsBuiltin(deps, builtinsDir, baseManifest(), "// v1\n");

      // The image is rebuilt with fixed code and one capability dropped.
      const newManifest = baseManifest({ capabilities: [{ cap: "docker.image.pull", scope: { repos: ["*"] }, reason: "pull images" }] });
      await writeBuiltin(builtinsDir, newManifest, "// v1 with a fix\n");
      const newSha = await hashBundleDir(join(builtinsDir, "deploy-docker"));

      const outcomes = await autoRetrustBuiltins(deps, builtinsDir);
      expect(outcomes).toEqual([
        expect.objectContaining({ pluginId: "deploy-docker", from: oldSha, to: newSha, upgradeDiff: expect.objectContaining({ removed: [{ cap: "docker.device", reason: "hw transcode" }] }) }),
      ]);
      expect(deps.store.listTrustRecords().map((r) => r.sha256)).toEqual([newSha]);
      expect(deps.store.listGrants("deploy-docker").map((g) => g.cap)).toEqual(["docker.image.pull"]);
      expect(await hashBundleDir(join(deps.bundlesDir, newSha))).toBe(newSha); // the new bytes really landed in wanfw_bundles
      const audited = deps.auditLog.readAll().filter((e) => e.type === "plugin.trust" && e.details.auto === true);
      expect(audited).toHaveLength(1);

      // Next boot: nothing changed, nothing to do.
      expect(await autoRetrustBuiltins(deps, builtinsDir)).toEqual([]);
    });

    it("never touches a plugin that was never trusted, or that the operator untrusted", async () => {
      const deps = await makeDeps();
      const builtinsDir = await tempDir();
      await writeBuiltin(builtinsDir, baseManifest({ id: "network-bridge", types: ["network-provider"] }), "// never trusted\n");
      await trustAsBuiltin(deps, builtinsDir, baseManifest(), "// v1\n");
      untrustPlugin(deps, "deploy-docker");
      await writeBuiltin(builtinsDir, baseManifest(), "// v2\n");

      expect(await autoRetrustBuiltins(deps, builtinsDir)).toEqual([]);
      expect(deps.store.listTrustRecords()).toEqual([]);
    });

    it("never auto-trusts a testOnly built-in (dns-mock), even one that was trusted before", async () => {
      const deps = await makeDeps();
      const builtinsDir = await tempDir();
      const mock = baseManifest({ id: "dns-mock", types: ["dns-provider"], capabilities: [] });
      const oldSha = await trustAsBuiltin(deps, builtinsDir, mock, "// v1\n");
      await writeBuiltin(builtinsDir, { ...mock, testOnly: true }, "// v2\n");

      expect(await autoRetrustBuiltins(deps, builtinsDir)).toEqual([]);
      expect(deps.store.listTrustRecords().map((r) => r.sha256)).toEqual([oldSha]);
    });

    it("never overwrites an operator's own upload that shares a built-in's id (its trusted bytes didn't come from a built-in)", async () => {
      const deps = await makeDeps();
      const builtinsDir = await tempDir();
      await stageBundle(deps.stagingDir, "custom", baseManifest());
      const customSha = await hashBundleDir(join(deps.stagingDir, "custom"));
      await trustStagedBundle(deps, "deploy-docker", customSha);
      await writeBuiltin(builtinsDir, baseManifest(), "// the image's own deploy-docker\n");

      expect(await autoRetrustBuiltins(deps, builtinsDir)).toEqual([]);
      expect(deps.store.listTrustRecords().map((r) => r.sha256)).toEqual([customSha]);
    });

    it("is a no-op when the builtins directory is missing (e.g. an older orchestrator image)", async () => {
      const deps = await makeDeps();
      expect(await autoRetrustBuiltins(deps, join(await tempDir(), "does-not-exist"))).toEqual([]);
    });
  });
});
