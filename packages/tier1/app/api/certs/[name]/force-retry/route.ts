import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { SESSION_COOKIE_NAME } from "../../../../../lib/auth";
import { isSessionValid } from "../../../../../lib/session-db";
import { forceRetryCert } from "../../../../../lib/orch";

/**
 * Cert force-retry (docs/internal/t6-decisions.md decision 1): proxies the status
 * socket's nudge-class POST /certs/:name/force-retry. Session-cookie
 * protected like the plugin upload route; CSRF covered by the same-origin
 * fetch from the certs page plus Next's built-in Origin/Host enforcement
 * on non-GET requests.
 */
export async function POST(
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
    const res = await forceRetryCert(name);
    return NextResponse.json(res.body ?? {}, { status: res.status });
  } catch (err) {
    return NextResponse.json({ error: "orchestrator_unreachable", message: (err as Error).message }, { status: 502 });
  }
}
