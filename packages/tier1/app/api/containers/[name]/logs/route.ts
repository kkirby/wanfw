import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { SESSION_COOKIE_NAME } from "../../../../../lib/auth";
import { isSessionValid } from "../../../../../lib/session-db";
import { getContainerLogs } from "../../../../../lib/orch";

/** Read-only logs proxy (docs/internal/t6-decisions.md decision 3): the orchestrator only serves wanfw.managed=true containers, so this can't be used to read a bystander's logs. */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ name: string }> },
): Promise<NextResponse> {
  const store = await cookies();
  const sessionId = store.get(SESSION_COOKIE_NAME)?.value;
  if (!sessionId || !isSessionValid(sessionId)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { name } = await params;
  const tail = Number(req.nextUrl.searchParams.get("tail") ?? "200");
  try {
    const res = await getContainerLogs(name, Number.isFinite(tail) ? tail : 200);
    return NextResponse.json(res.body ?? {}, { status: res.status });
  } catch (err) {
    return NextResponse.json({ error: "orchestrator_unreachable", message: (err as Error).message }, { status: 502 });
  }
}
