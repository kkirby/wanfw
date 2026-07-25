"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Code, Group, Modal, ScrollArea, Text } from "@mantine/core";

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
 * Per-service container log viewer + live stats. Fetches through tier1's
 * read-only proxy routes (managed containers only, docs/t6-decisions.md
 * decision 3) and refreshes on the same 4s cadence as the dashboard's
 * status poller while the modal is open. Fetch failures keep the
 * last-known content, matching status-poller.tsx's tolerance.
 */
export function LogsModal({ containerName }: { containerName?: string }) {
  const [opened, setOpened] = useState(false);
  const [logs, setLogs] = useState<string>("");
  const [stats, setStats] = useState<ContainerStats | null>(null);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    if (!containerName) return;
    try {
      const [logsRes, statsRes] = await Promise.all([
        fetch(`/api/containers/${encodeURIComponent(containerName)}/logs?tail=200`, { cache: "no-store" }),
        fetch(`/api/containers/${encodeURIComponent(containerName)}/stats`, { cache: "no-store" }),
      ]);
      if (logsRes.ok) {
        const body = (await logsRes.json()) as { logs?: string };
        setLogs(body.logs ?? "");
      }
      if (statsRes.ok) {
        const body = (await statsRes.json()) as { stats?: ContainerStats };
        setStats(body.stats ?? null);
      }
      setLoaded(true);
    } catch {
      // keep showing last-known content
    }
  }, [containerName]);

  useEffect(() => {
    if (!opened) return;
    void refresh();
    const interval = setInterval(() => void refresh(), 4000);
    return () => clearInterval(interval);
  }, [opened, refresh]);

  return (
    <>
      <Button variant="subtle" size="xs" disabled={!containerName} onClick={() => setOpened(true)}>
        Logs
      </Button>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        size="xl"
        title={
          <Group gap="sm">
            <Text fw={600}>{containerName}</Text>
            {stats && (
              <Badge variant="light" color="blue">
                CPU {stats.cpuPercent.toFixed(1)}% · Mem {formatBytes(stats.memoryBytes)}
                {stats.memoryLimitBytes > 0 ? ` / ${formatBytes(stats.memoryLimitBytes)}` : ""}
              </Badge>
            )}
          </Group>
        }
      >
        <ScrollArea h={420} type="auto">
          <Code block style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>
            {loaded ? (logs || "(no log output)") : "loading…"}
          </Code>
        </ScrollArea>
      </Modal>
    </>
  );
}
