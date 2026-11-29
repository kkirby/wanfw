"use client";

import { useTransition } from "react";
import { Alert, Badge, Button, Card, Group, Stack, Table, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconRefresh, IconDownload, IconArrowBackUp } from "@tabler/icons-react";
import type { ServiceUpdateStatus, UpdateSummary } from "../../../../lib/orch";
import { localTime, shortId, timeAgo, timeUntil } from "../../../../lib/format";
import { CopyCommand } from "../../../../components/copy-command";
import { applyServiceUpdateAction, checkServiceUpdateAction } from "../actions";

const SUMMARY: Record<UpdateSummary, { label: string; color: string }> = {
  off: { label: "updates off", color: "gray" },
  "not-checked": { label: "not checked yet", color: "gray" },
  "up-to-date": { label: "up to date", color: "teal" },
  "update-available": { label: "update available", color: "blue" },
  "waiting-for-window": { label: "update waiting for its window", color: "blue" },
  downloading: { label: "downloading update", color: "violet" },
  updating: { label: "installing update", color: "violet" },
  "check-failed": { label: "check failed", color: "orange" },
};

const MODE_TEXT: Record<ServiceUpdateStatus["policy"]["mode"], string> = {
  off: "Off -- never checks",
  notify: "Notify -- shows new versions and waits for you",
  auto: "Automatic -- installs new versions, rolls back if they fail",
};

/** The Status tab's image-update card: what runs, whether something newer exists, and Check / Update buttons. */
export function UpdatesCard({ serviceId, update, timeZone }: { serviceId: string; update: ServiceUpdateStatus; timeZone: string | null }) {
  const [checking, startCheck] = useTransition();
  const [applying, startApply] = useTransition();
  const summary = SUMMARY[update.summary];
  const canInstall = update.summary === "update-available" || update.summary === "waiting-for-window";
  const busy = update.summary === "downloading" || update.summary === "updating";
  const recent = update.lastResult && Date.now() - Date.parse(update.lastResult.at) < 7 * 86_400_000 ? update.lastResult : undefined;

  const run = (action: (id: string) => Promise<{ ok: boolean; message: string }>, start: typeof startCheck, title: string) =>
    start(async () => {
      const result = await action(serviceId);
      notifications.show({ color: result.ok ? "teal" : "red", title, message: result.message });
    });

  return (
    <Card withBorder>
      <Stack gap="sm">
        <Group justify="space-between">
          <Group gap="xs">
            <Text fw={600}>Image updates</Text>
            <Badge color={summary.color} variant="light">
              {summary.label}
            </Badge>
          </Group>
          <Group gap="xs">
            <Button size="xs" variant="default" leftSection={<IconRefresh size={14} />} loading={checking} disabled={busy} onClick={() => run(checkServiceUpdateAction, startCheck, "Checked")}>
              Check now
            </Button>
            {canInstall && (
              <Button size="xs" leftSection={<IconDownload size={14} />} loading={applying} onClick={() => run(applyServiceUpdateAction, startApply, "Update")}>
                Update now
              </Button>
            )}
          </Group>
        </Group>

        {recent?.kind === "rolled-back" && (
          <Alert color="red" icon={<IconArrowBackUp />} title={`Rolled back ${timeAgo(recent.at)}`} p="xs">
            {recent.detail}. The previous version is running again, and that version won&apos;t be installed automatically.
          </Alert>
        )}
        {recent?.kind === "failed" && (
          <Alert color="orange" title={`Update failed ${timeAgo(recent.at)}`} p="xs">
            {recent.detail}
          </Alert>
        )}
        {update.summary === "check-failed" && (
          <Alert color="orange" title="Couldn't check for updates" p="xs">
            {update.checkError}
          </Alert>
        )}

        <Table>
          <Table.Tbody>
            <Row label="Image">{update.ref}</Row>
            {update.running && (
              <Row label="Running">
                {`${shortId(update.running.imageId)} since ${localTime(update.running.since)}`}
                {update.localOnly ? " (built on this machine)" : ""}
              </Row>
            )}
            <Row label="Setting">
              {MODE_TEXT[update.policy.mode]}
              {update.policy.mode !== "off" && `; checks ${update.policy.check === "6h" ? "every 6 hours" : update.policy.check}`}
              {update.policy.mode === "auto" && update.policy.window && `; installs ${update.policy.window}${timeZone ? ` (${timeZone})` : ""}`}
            </Row>
            {update.policy.mode !== "off" && (
              <Row label="Last check">
                {update.localOnly ? "watches for rebuilds every minute" : `${timeAgo(update.lastCheckedAt)}${update.nextCheckAt ? `; next in ${timeUntil(update.nextCheckAt)}` : ""}`}
              </Row>
            )}
            {update.available && (
              <Row label="Available">
                {update.available.local ? "a rebuilt image" : `version ${shortId(update.available.digest ?? update.available.imageId)}`}
                {`, found ${timeAgo(update.available.since)}`}
                {update.available.waitingForWindow ? `; installs automatically at ${update.policy.window?.split("-")[0]}` : ""}
              </Row>
            )}
            {update.downloading && <Row label="Downloading">{`since ${timeAgo(update.downloading.since)}`}</Row>}
            {update.watch && (
              <Row label="Installing">{`${shortId(update.watch.imageId)}; watched for problems for another ${timeUntil(update.watch.until)}, then it counts as good`}</Row>
            )}
            {recent?.kind === "updated" && <Row label="Last update">{`${timeAgo(recent.at)}: ${shortId(recent.from)} -> ${shortId(recent.to)}`}</Row>}
          </Table.Tbody>
        </Table>

        <Text size="xs" c="dimmed">
          Change these in the Settings tab (Image updates). From the host: <code>wanfwctl update {serviceId}</code> installs now, <code>wanfwctl update rollback {serviceId}</code> goes back.
        </Text>
        {update.previous && !busy && <CopyCommand command={`wanfwctl update rollback ${serviceId}`} />}
      </Stack>
    </Card>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Table.Tr>
      <Table.Td w={160}>
        <Text size="sm" c="dimmed">
          {label}
        </Text>
      </Table.Td>
      <Table.Td>
        <Text size="sm">{children}</Text>
      </Table.Td>
    </Table.Tr>
  );
}
