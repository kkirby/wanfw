"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Text } from "@mantine/core";

/**
 * The certs page's "Retry now" action (docs/internal/t6-decisions.md decision 1):
 * calls the tier1 force-retry proxy route, which forwards the status
 * socket's nudge-class POST. Shown only for a cert with recorded failures
 * -- force-retry can't renew a healthy cert early, so a button there would
 * be a no-op.
 */
export function ForceRetryButton({ certName }: { certName: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function retry() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/certs/${encodeURIComponent(certName)}/force-retry`, { method: "POST" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        setError(body.message ?? `retry failed (${res.status})`);
        return;
      }
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="xs" variant="light" color="orange" loading={busy} onClick={() => void retry()}>
        Retry now
      </Button>
      {error && (
        <Text size="xs" c="red" mt={4}>
          {error}
        </Text>
      )}
    </>
  );
}
