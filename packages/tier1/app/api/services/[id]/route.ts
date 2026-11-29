import { NextResponse } from "next/server";
import { getServiceStatus, getUpdates, listGatedPlans } from "../../../../lib/orch";
import { SERVICE_ID_RE } from "../../../../lib/desired-write";

export const dynamic = "force-dynamic";

/** Live status, gate entry and image-update status for one service (the detail page polls this). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!SERVICE_ID_RE.test(id)) return NextResponse.json({ error: "invalid service id" }, { status: 400 });
  try {
    const [status, plans, updates] = await Promise.all([getServiceStatus(id), listGatedPlans(), getUpdates().catch(() => undefined)]);
    return NextResponse.json(
      {
        status: status ?? null,
        plan: plans.find((p) => p.serviceId === id) ?? null,
        update: updates?.services.find((s) => s.serviceId === id) ?? null,
        timeZone: updates?.timeZone ?? null,
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
