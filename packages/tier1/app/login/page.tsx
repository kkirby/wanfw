import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "../../lib/auth";
import { hasAdminUser, isSessionValid } from "../../lib/session-db";
import { LoginForm } from "./login-form";

// Rendered per request (it depends on whether an admin exists, and the CSP nonce must be per request).
export const dynamic = "force-dynamic";

export const metadata = { title: "Log in · wanfw" };

export default async function LoginPage() {
  if (!hasAdminUser()) redirect("/setup");
  const sessionId = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  if (sessionId && isSessionValid(sessionId)) redirect("/");
  return <LoginForm />;
}
