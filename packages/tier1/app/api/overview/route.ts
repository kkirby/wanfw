import { NextResponse } from "next/server";
import { buildOverview } from "../../../lib/overview";

export const dynamic = "force-dynamic";

/** Live data for the Overview page (polled every few seconds; session-protected by middleware like every other route). */
export async function GET() {
  return NextResponse.json(await buildOverview(), { headers: { "cache-control": "no-store" } });
}
