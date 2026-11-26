import { NextResponse } from "next/server";
import { getServiceStatus, listGatedPlans } from "../../../../lib/orch";
import { SERVICE_ID_RE } from "../../../../lib/desired-write";

export const dynamic = "force-dynamic";

/** Live status + gate entry for one service (the detail page polls this). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!SERVICE_ID_RE.test(id)) return NextResponse.json({ error: "invalid service id" }, { status: 400 });
  try {
    const [status, plans] = await Promise.all([getServiceStatus(id), listGatedPlans()]);
    return NextResponse.json({ status: status ?? null, plan: plans.find((p) => p.serviceId === id) ?? null }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
