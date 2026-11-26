import type { StateStore } from "../state-store/store.js";
import type { PluginInvoker } from "../reconciler/plan-stage.js";
import type { FrameworkRolesHolder } from "../reconciler/core-stages.js";

/** Records older than this are treated as abandoned regardless of when the current attempt started. */
const STALE_CHALLENGE_MS = 3600_000;

/**
 * Deletes `_acme-challenge` TXT records the DNS broker set and never saw
 * deleted: those set during the attempt that just finished (`since`), and
 * any older than an hour (left by an attempt that was killed outright).
 * Only records the broker itself created are touched -- never a broad
 * sweep by name, which could delete records the operator made.
 */
export async function cleanupChallengeRecords(
  deps: {
    store: StateStore;
    pluginInvoker: PluginInvoker;
    rolesHolder: FrameworkRolesHolder;
    zoneLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
    now?: () => Date;
  },
  since: string,
): Promise<number> {
  const dnsProviderId = deps.rolesHolder.roles.dnsProvider;
  if (!dnsProviderId) return 0;
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const leftovers = deps.store
    .listChallengeRecords()
    .filter((r) => Date.parse(r.set_at) >= Date.parse(since) || nowMs - Date.parse(r.set_at) > STALE_CHALLENGE_MS);
  let removed = 0;
  for (const r of leftovers) {
    const record = { type: "TXT", name: r.name, value: r.value };
    const result = await deps.zoneLock(r.zone.toLowerCase(), () =>
      deps.pluginInvoker(dnsProviderId, "dns.apply", { zone: r.zone, action: "delete", record }),
    );
    if (result.ok) {
      deps.store.recordChallengeDeleted({ zone: r.zone, name: r.name, value: r.value });
      removed += 1;
    }
  }
  return removed;
}
