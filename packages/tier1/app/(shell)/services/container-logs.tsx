"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Code, Group, ScrollArea, Switch, Text } from "@mantine/core";

interface ContainerStats {
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
  return `${(bytes / 1024).toFixed(0)} KiB`;
}

/**
 * A managed container's recent logs + a CPU/memory snapshot, refreshed
 * every 4s while `active` (read-only proxy routes; managed containers only).
 */
export function ContainerLogs({ containerName, active = true }: { containerName?: string; active?: boolean }) {
  const [logs, setLogs] = useState("");
  const [stats, setStats] = useState<ContainerStats | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [follow, setFollow] = useState(true);

  const refresh = useCallback(async () => {
    if (!containerName) return;
    try {
      const [logsRes, statsRes] = await Promise.all([
        fetch(`/api/containers/${encodeURIComponent(containerName)}/logs?tail=300`, { cache: "no-store" }),
        fetch(`/api/containers/${encodeURIComponent(containerName)}/stats`, { cache: "no-store" }),
      ]);
      if (logsRes.ok) setLogs(((await logsRes.json()) as { logs?: string }).logs ?? "");
      if (statsRes.ok) setStats(((await statsRes.json()) as { stats?: ContainerStats }).stats ?? null);
      setFailed(!logsRes.ok);
      setLoaded(true);
    } catch {
      setFailed(true);
    }
  }, [containerName]);

  useEffect(() => {
    if (!active || !follow) return;
    void refresh();
    const interval = setInterval(() => void refresh(), 4000);
    return () => clearInterval(interval);
  }, [active, follow, refresh]);

  if (!containerName) {
    return (
      <Text size="sm" c="dimmed">
        No container yet.
      </Text>
    );
  }
  return (
    <>
      <Group justify="space-between" mb="xs">
        <Group gap="xs">
          <Text fw={600} size="sm">
            {containerName}
          </Text>
          {stats && (
            <Badge variant="light">
              CPU {stats.cpuPercent.toFixed(1)}% · Mem {formatBytes(stats.memoryBytes)}
              {stats.memoryLimitBytes > 0 ? ` / ${formatBytes(stats.memoryLimitBytes)}` : ""}
            </Badge>
          )}
          {failed && (
            <Badge color="red" variant="light">
              couldn&apos;t refresh
            </Badge>
          )}
        </Group>
        <Switch size="xs" label="Live" checked={follow} onChange={(e) => setFollow(e.currentTarget.checked)} />
      </Group>
      <ScrollArea h={460} type="auto">
        <Code block style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>
          {loaded ? logs || "(no log output)" : "loading…"}
        </Code>
      </ScrollArea>
    </>
  );
}
