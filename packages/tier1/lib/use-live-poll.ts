"use client";

import { useEffect, useRef, useState } from "react";

export type PollProblem = "unreachable" | "session-expired" | null;

/**
 * Polls a JSON endpoint and keeps the last good value, but SAYS when
 * something's wrong instead of silently freezing (the old dashboard poller
 * swallowed every error -- including an expired session, where middleware
 * answers with the login page's HTML). Pauses while the tab is hidden and
 * refreshes as soon as it's visible again.
 */
export function useLivePoll<T>(url: string, initial: T, intervalMs = 4000): { data: T; problem: PollProblem; updatedAt: number } {
  const [data, setData] = useState<T>(initial);
  const [problem, setProblem] = useState<PollProblem>(null);
  const [updatedAt, setUpdatedAt] = useState(() => Date.now());
  const inFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      if (inFlight.current || document.hidden) return;
      inFlight.current = true;
      try {
        const res = await fetch(url, { cache: "no-store", redirect: "manual" });
        const isJson = res.headers.get("content-type")?.includes("application/json");
        if (res.type === "opaqueredirect" || res.redirected || (res.ok && !isJson) || res.status === 401) {
          if (!cancelled) setProblem("session-expired");
          return;
        }
        if (!res.ok) {
          if (!cancelled) setProblem("unreachable");
          return;
        }
        const body = (await res.json()) as T;
        if (!cancelled) {
          setData(body);
          setProblem(null);
          setUpdatedAt(Date.now());
        }
      } catch {
        if (!cancelled) setProblem("unreachable");
      } finally {
        inFlight.current = false;
      }
    };
    const id = setInterval(() => void poll(), intervalMs);
    const onVisible = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [url, intervalMs]);

  return { data, problem, updatedAt };
}
