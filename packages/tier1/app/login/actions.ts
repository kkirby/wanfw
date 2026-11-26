"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME, verifyPassword } from "../../lib/auth";
import {
  checkAndRecordLoginAttempt,
  createSession,
  getAdminPasswordHash,
  hasAdminUser,
  resetLoginAttempts,
} from "../../lib/session-db";

export interface LoginActionState {
  error?: string;
}

export async function loginAction(_prevState: LoginActionState, formData: FormData): Promise<LoginActionState> {
  const password = String(formData.get("password") ?? "");
  const headerList = await headers();
  // x-forwarded-for is client-controlled here (nothing in front of tier1
  // sets it), so it only buckets well-behaved clients; the global ceiling in
  // checkAndRecordLoginAttempt is what actually bounds guessing.
  const ip = headerList.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";

  const { allowed } = checkAndRecordLoginAttempt(ip);
  if (!allowed) {
    return { error: "Too many attempts. Try again in a few minutes." };
  }

  if (!hasAdminUser()) {
    return { error: "No admin account is configured yet." };
  }

  const passwordHash = getAdminPasswordHash();
  const valid = passwordHash ? await verifyPassword(passwordHash, password) : false;
  if (!valid) {
    return { error: "Incorrect password." };
  }

  resetLoginAttempts(ip);
  const session = createSession();
  const store = await cookies();
  store.set(SESSION_COOKIE_NAME, session.id, {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    expires: new Date(session.expiresAt),
  });

  redirect("/");
}
