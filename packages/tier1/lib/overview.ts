import "server-only";
import {
  getExposure,
  getFrameworkStatus,
  listCerts,
  listGatedPlans,
  listServiceStatuses,
  getUpdates,
  type CertListEntry,
  type ServiceUpdateStatus,
  type ExposureStatus,
  type FrameworkStatus,
  type ServiceStatusDoc,
} from "./orch";
import { listServiceIds, readServiceDoc } from "./desired-write";

export interface OverviewService {
  id: string;
  displayName?: string;
  hostname?: string;
  status?: ServiceStatusDoc;
  update?: Pick<ServiceUpdateStatus, "summary" | "policy">;
}

export interface Overview {
  framework: FrameworkStatus | null;
  exposure: ExposureStatus | null;
  services: OverviewService[];
  pendingApprovals: number;
  /** Services with a newer image waiting to be installed. */
  updatesAvailable: number;
  certs: CertListEntry[];
  /** Set when the orchestrator couldn't be reached; the rest is then empty or partial. */
  unreachable?: string;
}

/**
 * Everything the Overview page shows, in one round trip -- served both to
 * the server-rendered page and to its live poll (GET /api/overview). Desired
 * state comes from wanfw_desired directly, so services still list (without
 * status) when the orchestrator is down.
 */
export async function buildOverview(): Promise<Overview> {
  const ids = await listServiceIds();
  const docs = await Promise.all(ids.map((id) => readServiceDoc(id)));
  const base = ids.map((id, i) => {
    const expose = docs[i]?.spec.expose as { hostname?: string } | undefined;
    return { id, displayName: docs[i]?.metadata.displayName, hostname: expose?.hostname };
  });

  try {
    const [frameworkRes, exposure, statuses, plans, certs, updates] = await Promise.all([
      getFrameworkStatus(),
      getExposure().catch(() => undefined),
      listServiceStatuses(),
      listGatedPlans(),
      listCerts().catch(() => [] as CertListEntry[]),
      getUpdates().catch(() => undefined),
    ]);
    const byId = new Map(statuses.map((s) => [s.serviceId, s]));
    const updateById = new Map((updates?.services ?? []).map((u) => [u.serviceId, { summary: u.summary, policy: u.policy }]));
    return {
      framework: frameworkRes.status === 200 ? (frameworkRes.body as FrameworkStatus) : null,
      exposure: exposure ?? null,
      services: base.map((s) => ({ ...s, status: byId.get(s.id), update: updateById.get(s.id) })),
      pendingApprovals: plans.filter((p) => !p.approved).length,
      updatesAvailable: (updates?.services ?? []).filter((u) => u.summary === "update-available" || u.summary === "waiting-for-window").length,
      certs,
    };
  } catch (err) {
    return { framework: null, exposure: null, services: base, pendingApprovals: 0, updatesAvailable: 0, certs: [], unreachable: (err as Error).message };
  }
}
