import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { canonicalJSONStringify, hashBundleDir, validateManifest, type JsonValue, type Manifest } from "@wanfw/core-schemas";
import type { StateStore } from "../state-store/store.js";
import type { AuditLog } from "../audit-log.js";
import {
  canonicalGrantPayload,
  canonicalTrustRecordPayload,
  type SigningKeyManager,
} from "../signing-key.js";
import { findStagedBundle } from "./staging.js";
import { copyBundleInto } from "./copy-bundle.js";
import { writeBundleFiles, type BundleFile } from "./write-bundle-files.js";

export class TrustFlowError extends Error {}

export interface TrustFlowDeps {
  store: StateStore;
  signingKey: SigningKeyManager;
  auditLog: AuditLog;
  stagingDir: string;
  bundlesDir: string;
}

export interface CapabilityDiffEntry {
  cap: string;
  reason: string;
}

export interface TrustResult {
  pluginId: string;
  version: string;
  sha256: string;
  grantedCaps: string[];
  /** Present when this trust call replaces a previously-trusted version of the same plugin. */
  upgradeDiff?: UpgradeDiff;
}

export interface UpgradeDiff {
  added: CapabilityDiffEntry[];
  removed: CapabilityDiffEntry[];
  /** Same capability, different scope (e.g. a bind-mount allowlist that widened or narrowed). */
  scopeChanged: Array<{ cap: string; from: JsonValue; to: JsonValue }>;
}

interface GrantLike {
  cap: string;
  scope: JsonValue;
  reason: string;
}

function computeUpgradeDiff(previous: GrantLike[] | undefined, next: Manifest): UpgradeDiff | undefined {
  if (!previous) return undefined;
  const scopesOf = (grants: GrantLike[]) => {
    const byCap = new Map<string, string[]>();
    for (const g of grants) byCap.set(g.cap, [...(byCap.get(g.cap) ?? []), canonicalJSONStringify(g.scope)].sort());
    return byCap;
  };
  const nextGrants: GrantLike[] = next.capabilities.map((c) => ({ cap: c.cap, scope: c.scope as JsonValue, reason: c.reason }));
  const prevScopes = scopesOf(previous);
  const nextScopes = scopesOf(nextGrants);
  const added = nextGrants.filter((c) => !prevScopes.has(c.cap)).map((c) => ({ cap: c.cap, reason: c.reason }));
  const removed = previous.filter((c) => !nextScopes.has(c.cap)).map((c) => ({ cap: c.cap, reason: c.reason }));
  const scopeChanged = [...nextScopes.entries()]
    .filter(([cap, scopes]) => prevScopes.has(cap) && JSON.stringify(prevScopes.get(cap)) !== JSON.stringify(scopes))
    .map(([cap, scopes]) => ({
      cap,
      from: prevScopes.get(cap)!.map((s) => JSON.parse(s) as JsonValue) as JsonValue,
      to: scopes.map((s) => JSON.parse(s) as JsonValue) as JsonValue,
    }));
  return { added: dedupeByCap(added), removed: dedupeByCap(removed), scopeChanged };
}

function dedupeByCap(entries: CapabilityDiffEntry[]): CapabilityDiffEntry[] {
  const seen = new Set<string>();
  return entries.filter((e) => (seen.has(e.cap) ? false : (seen.add(e.cap), true)));
}

/** The grants a trusted manifest should produce: one per declared capability, signed under the current key. */
function grantRowsFor(deps: Pick<TrustFlowDeps, "signingKey">, manifest: Manifest, now: string) {
  return manifest.capabilities.map((cap) => {
    const scopeJson = JSON.stringify(cap.scope);
    return {
      plugin_id: manifest.id,
      cap: cap.cap,
      scope_json: scopeJson,
      sig: deps.signingKey.sign(canonicalGrantPayload(manifest.id, cap.cap, scopeJson)),
      created_at: now,
    };
  });
}

/** Trusting REPLACES: after this, `sha256` is the plugin's only live trust record and the manifest's capabilities are its only live grants. */
function recordTrustAndGrants(deps: TrustFlowDeps, manifest: Manifest, sha256: string): void {
  const now = new Date().toISOString();
  const grantedCapsJson = JSON.stringify(manifest.capabilities.map((c) => c.cap));
  deps.store.replaceTrust(
    {
      plugin_id: manifest.id,
      version: manifest.version,
      sha256,
      granted_caps_json: grantedCapsJson,
      sig: deps.signingKey.sign(canonicalTrustRecordPayload(manifest.id, manifest.version, sha256, grantedCapsJson)),
      created_at: now,
    },
    grantRowsFor(deps, manifest, now),
  );
}

/** The live grants a plugin holds right now, with each capability's reason recovered from its trusted manifest when the bundle is on disk. */
async function currentGrants(deps: TrustFlowDeps, pluginId: string): Promise<GrantLike[] | undefined> {
  const live = deps.store.listTrustRecords().filter((r) => r.plugin_id === pluginId);
  if (live.length === 0) return undefined;
  const manifest = await readTrustedManifest(deps.bundlesDir, live[live.length - 1]!.sha256);
  const reasons = new Map((manifest?.capabilities ?? []).map((c) => [c.cap, c.reason]));
  return deps.store.listGrants(pluginId).map((g) => ({
    cap: g.cap,
    scope: JSON.parse(g.scope_json) as JsonValue,
    reason: reasons.get(g.cap) ?? "",
  }));
}

async function readTrustedManifest(bundlesDir: string, sha256: string): Promise<Manifest | undefined> {
  try {
    const result = validateManifest(JSON.parse(await readFile(join(bundlesDir, sha256, "manifest.json"), "utf8")));
    return result.valid ? result.manifest : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `wanfwctl plugin trust <id>@<hash>`: the staged bundle must match both id
 * and hash exactly (invariant: staging a different bundle after trust
 * changes nothing, since the pinned hash no longer matches anything
 * staged). Copies into wanfw_bundles/<sha256>/, records trust + grants
 * signed under the current key, audits.
 */
export async function trustStagedBundle(deps: TrustFlowDeps, id: string, sha256: string): Promise<TrustResult> {
  const staged = await findStagedBundle(deps.stagingDir, id, sha256);
  if (!staged || !staged.manifest) {
    throw new TrustFlowError(`no staged bundle matches ${id}@${sha256}`);
  }

  const previous = await currentGrants(deps, id);
  await copyBundleInto(staged.bundleDir, deps.bundlesDir, sha256);
  recordTrustAndGrants(deps, staged.manifest, sha256);

  deps.auditLog.append({
    type: "plugin.trust",
    details: { pluginId: id, version: staged.manifest.version, sha256 },
  });

  return {
    pluginId: id,
    version: staged.manifest.version,
    sha256,
    grantedCaps: staged.manifest.capabilities.map((c) => c.cap),
    upgradeDiff: computeUpgradeDiff(previous, staged.manifest),
  };
}

/** `wanfwctl plugin trust --builtin-all`: pulls each built-in's manifest+bytes from the pluginhost and trusts it. */
export async function trustBuiltin(
  deps: TrustFlowDeps,
  builtin: { id: string; version: string; manifest: Manifest; sha256: string; files: BundleFile[] },
): Promise<TrustResult> {
  const previous = await currentGrants(deps, builtin.id);
  await writeBundleFiles(deps.bundlesDir, builtin.sha256, builtin.files);
  recordTrustAndGrants(deps, builtin.manifest, builtin.sha256);

  deps.auditLog.append({
    type: "plugin.trust",
    details: { pluginId: builtin.id, version: builtin.version, sha256: builtin.sha256, builtin: true },
  });

  return {
    pluginId: builtin.id,
    version: builtin.version,
    sha256: builtin.sha256,
    grantedCaps: builtin.manifest.capabilities.map((c) => c.cap),
    upgradeDiff: computeUpgradeDiff(previous, builtin.manifest),
  };
}

/** `wanfwctl plugin untrust <id>`: revokes trust + every live grant. Subsequent plans fail validation (T3.6). */
export function untrustPlugin(deps: TrustFlowDeps, id: string): void {
  const live = deps.store.listTrustRecords().filter((r) => r.plugin_id === id);
  if (live.length === 0) {
    throw new TrustFlowError(`plugin ${id} is not currently trusted`);
  }
  for (const record of live) {
    deps.store.revokeTrustRecord(record.plugin_id, record.version);
  }
  for (const grant of deps.store.listGrants(id)) {
    deps.store.revokeGrant(grant.id);
  }
  deps.auditLog.append({ type: "plugin.untrust", details: { pluginId: id } });
}

function grantKey(cap: string, scope: JsonValue): string {
  return `${cap}\u0000${canonicalJSONStringify(scope)}`;
}

/**
 * Boot-time repair: makes every live trust record's grants exactly the
 * capabilities its own trusted manifest declares. Before trusting
 * replaced instead of appended, every re-trust (each `wanfwctl init`,
 * each `--builtin-all`) left the previous grants live alongside the new
 * ones, so a deployment may hold duplicates -- or capabilities a newer
 * manifest dropped or narrowed. Records whose bundle isn't on disk are left
 * alone: there is no manifest to compare against.
 */
export async function normalizeGrantsToTrustedManifests(
  deps: TrustFlowDeps,
): Promise<Array<{ pluginId: string; before: number; after: number }>> {
  const changes: Array<{ pluginId: string; before: number; after: number }> = [];
  for (const record of deps.store.listTrustRecords()) {
    const manifest = await readTrustedManifest(deps.bundlesDir, record.sha256);
    if (!manifest || manifest.id !== record.plugin_id) continue;
    const expected = manifest.capabilities.map((c) => grantKey(c.cap, c.scope as JsonValue)).sort();
    const live = deps.store.listGrants(record.plugin_id);
    const actual = live.map((g) => grantKey(g.cap, JSON.parse(g.scope_json) as JsonValue)).sort();
    if (JSON.stringify(expected) === JSON.stringify(actual)) continue;

    deps.store.replaceGrants(record.plugin_id, grantRowsFor(deps, manifest, new Date().toISOString()));
    deps.auditLog.append({
      type: "plugin.grants.normalized",
      details: { pluginId: record.plugin_id, sha256: record.sha256, before: live.length, after: manifest.capabilities.length },
    });
    changes.push({ pluginId: record.plugin_id, before: live.length, after: manifest.capabilities.length });
  }
  return changes;
}

export interface LocalBuiltin {
  id: string;
  version: string;
  manifest: Manifest;
  sha256: string;
  files: BundleFile[];
}

/**
 * Every valid built-in bundle under `builtinsDir` (the orchestrator image's
 * own copy), with its hash and bytes. A missing directory, or an entry
 * whose manifest is unreadable or invalid, is skipped rather than fatal.
 */
export async function readLocalBuiltins(builtinsDir: string): Promise<LocalBuiltin[]> {
  const entries = await readdir(builtinsDir, { withFileTypes: true }).catch(() => []);
  const builtins: LocalBuiltin[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const bundleDir = join(builtinsDir, entry.name);
    let manifest: Manifest | undefined;
    try {
      const result = validateManifest(JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8")));
      manifest = result.valid ? result.manifest : undefined;
    } catch {
      manifest = undefined;
    }
    if (!manifest) continue;
    const files: BundleFile[] = [];
    for (const absPath of await listFilesRecursive(bundleDir)) {
      files.push({ relPath: relative(bundleDir, absPath), contentBase64: (await readFile(absPath)).toString("base64") });
    }
    builtins.push({ id: manifest.id, version: manifest.version, manifest, sha256: await hashBundleDir(bundleDir), files });
  }
  return builtins;
}

export interface BuiltinRetrustOutcome {
  pluginId: string;
  version: string;
  from: string;
  to: string;
  upgradeDiff?: UpgradeDiff;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFilesRecursive(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/**
 * Boot-time built-in upgrade. The orchestrator image ships the same
 * built-in bundles as the pluginhost image (deploy/assemble-builtins.sh);
 * when a built-in's bytes in THIS image differ from the bundle currently
 * trusted for it, the new bytes are trusted in its place -- grants
 * replaced from the new manifest, the old record revoked, all in one
 * transaction, audited with the capability diff. Before this, rebuilding
 * the images changed nothing that actually ran: invocation executes the
 * trusted sha's copy in wanfw_bundles, so every fix to a built-in plugin
 * silently stayed undeployed until someone re-ran
 * `wanfwctl plugin trust --builtin-all` (which also trusts test-only
 * plugins).
 *
 * Deliberately narrow:
 * - only a plugin that is CURRENTLY trusted is touched -- never one the
 *   operator never trusted, or explicitly untrusted;
 * - only when the currently trusted bytes themselves came from a
 *   built-in (per the signed audit log), so an operator's own upload
 *   that happens to share a built-in's id is never overwritten;
 * - never a manifest marked `testOnly` (dns-mock);
 * - the bytes come from the orchestrator's own image, never from the
 *   pluginhost: the pluginhost runs plugin code, so it must not be able
 *   to choose what gets trusted.
 *
 * See docs/threat-model.md: building/upgrading the stack is the trust act
 * for built-ins.
 */
export async function autoRetrustBuiltins(deps: TrustFlowDeps, builtinsDir: string): Promise<BuiltinRetrustOutcome[]> {
  const builtinProvenance = new Set(
    deps.auditLog
      .readAll()
      .filter((e) => e.type === "plugin.trust" && e.details.builtin === true)
      .map((e) => `${String(e.details.pluginId)}@${String(e.details.sha256)}`),
  );

  const outcomes: BuiltinRetrustOutcome[] = [];
  for (const builtin of await readLocalBuiltins(builtinsDir)) {
    const manifest = builtin.manifest;
    if (manifest.testOnly) continue;

    const live = deps.store.listTrustRecords().filter((r) => r.plugin_id === manifest.id);
    if (live.length === 0) continue;
    const current = live[live.length - 1]!;
    const sha256 = builtin.sha256;
    if (current.sha256 === sha256) continue;
    if (!builtinProvenance.has(`${manifest.id}@${current.sha256}`)) continue;

    const previous = await currentGrants(deps, manifest.id);
    await writeBundleFiles(deps.bundlesDir, sha256, builtin.files);
    recordTrustAndGrants(deps, manifest, sha256);
    const upgradeDiff = computeUpgradeDiff(previous, manifest);
    deps.auditLog.append({
      type: "plugin.trust",
      details: {
        pluginId: manifest.id,
        version: manifest.version,
        sha256,
        builtin: true,
        auto: true,
        from: current.sha256,
        ...(upgradeDiff ? { upgradeDiff: upgradeDiff as unknown as JsonValue } : {}),
      },
    });
    outcomes.push({ pluginId: manifest.id, version: manifest.version, from: current.sha256, to: sha256, upgradeDiff });
  }
  return outcomes;
}
