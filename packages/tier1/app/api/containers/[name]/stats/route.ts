import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { SESSION_COOKIE_NAME } from "../../../../../lib/auth";
import { isSessionValid } from "../../../../../lib/session-db";
import { getContainerStats } from "../../../../../lib/orch";

/** Read-only stats proxy -- same managed-containers-only scoping as the logs route. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ name: string }> },
): Promise<NextResponse> {
  const store = await cookies();
  const sessionId = store.get(SESSION_COOKIE_NAME)?.value;
  if (!sessionId || !isSessionValid(sessionId)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { name } = await params;
  try {
    const res = await getContainerStats(name);
    return NextResponse.json(res.body ?? {}, { status: res.status });
  } catch (err) {
    return NextResponse.json({ error: "orchestrator_unreachable", message: (err as Error).message }, { status: 502 });
  }
}
