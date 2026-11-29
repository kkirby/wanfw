"use client";

import { Alert, Anchor, Badge, Card, Group, List, Stack, Table, Tabs, Text, Title } from "@mantine/core";
import { IconActivity, IconAdjustments, IconAlertTriangle, IconFileText, IconInfoCircle } from "@tabler/icons-react";
import { useState } from "react";
import type { GatedPlan, RunSummary, ServiceStatusDoc, ServiceUpdateStatus } from "../../../../lib/orch";
import type { FieldNode } from "../../../../lib/schema-form/types";
import { useLivePoll } from "../../../../lib/use-live-poll";
import { daysUntil, localTime, timeAgo } from "../../../../lib/format";
import { PHASE_COLOR, StageErrorAlert } from "../../../../components/error-alert/ErrorAlert";
import { CopyCommand } from "../../../../components/copy-command";
import { ServiceFormClient } from "../service-form-client";
import { ContainerLogs } from "../container-logs";
import { DeleteServiceButton } from "./delete-button";
import { UpdatesCard } from "./updates-card";

export interface ServiceDetailProps {
  id: string;
  displayName?: string;
  hostname?: string;
  initialStatus: ServiceStatusDoc | null;
  initialPlan: GatedPlan | null;
  initialUpdate?: ServiceUpdateStatus | null;
  initialTimeZone?: string | null;
  runs: RunSummary[];
  fields: FieldNode[];
  spec: Record<string, unknown>;
}

export function ServiceDetail(props: ServiceDetailProps) {
  const [tab, setTab] = useState<string | null>("status");
  const { data, problem } = useLivePoll<{ status: ServiceStatusDoc | null; plan: GatedPlan | null; update?: ServiceUpdateStatus | null; timeZone?: string | null }>(
    `/api/services/${props.id}`,
    { status: props.initialStatus, plan: props.initialPlan, update: props.initialUpdate ?? null, timeZone: props.initialTimeZone ?? null },
  );
  const status = data.status;
  const phase = status?.phase ?? "pending";

  return (
    <Stack gap="md">
      <Group justify="space-between" align="flex-start">
        <div>
          <Group gap="sm">
            <Title order={2}>{props.displayName ?? props.id}</Title>
            <Badge size="lg" color={PHASE_COLOR[phase] ?? "gray"}>
              {phase}
            </Badge>
          </Group>
          {props.hostname && (
            <Anchor href={`https://${props.hostname}`} target="_blank" rel="noreferrer" size="sm">
              https://{props.hostname}
            </Anchor>
          )}
        </div>
      </Group>
      {problem === "session-expired" && <Alert color="yellow">Your session expired; this page stopped updating.</Alert>}
      {problem === "unreachable" && <Alert color="red">Can&apos;t reach the orchestrator right now; showing the last known state.</Alert>}
      {data.plan && !data.plan.approved && <ApprovalCard plan={data.plan} />}

      <Tabs value={tab} onChange={setTab} keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="status" leftSection={<IconInfoCircle size={16} />}>
            Status
          </Tabs.Tab>
          <Tabs.Tab value="activity" leftSection={<IconActivity size={16} />}>
            Activity
          </Tabs.Tab>
          <Tabs.Tab value="logs" leftSection={<IconFileText size={16} />}>
            Logs
          </Tabs.Tab>
          <Tabs.Tab value="settings" leftSection={<IconAdjustments size={16} />}>
            Settings
          </Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="status" pt="md">
          <Stack>
            <StatusPanel status={status} imageRef={data.update?.ref} />
            {data.update && <UpdatesCard serviceId={props.id} update={data.update} timeZone={data.timeZone ?? null} />}
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="activity" pt="md">
          <ActivityPanel id={props.id} runs={props.runs} />
        </Tabs.Panel>
        <Tabs.Panel value="logs" pt="md">
          <Card withBorder>
            <ContainerLogs containerName={status?.containerName} active={tab === "logs"} />
          </Card>
        </Tabs.Panel>
        <Tabs.Panel value="settings" pt="md">
          <Stack>
            <ServiceFormClient serviceId={props.id} fields={props.fields} initialDisplayName={props.displayName} initialSpec={props.spec} />
            <Card withBorder>
              <Group justify="space-between">
                <div>
                  <Text fw={600}>Delete this service</Text>
                  <Text size="sm" c="dimmed">
                    Removes its container and network. Its data volumes are kept unless you choose otherwise.
                  </Text>
                </div>
                <DeleteServiceButton id={props.id} />
              </Group>
            </Card>
          </Stack>
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function ApprovalCard({ plan }: { plan: GatedPlan }) {
  return (
    <Card withBorder padding="lg" style={{ borderColor: "var(--mantine-color-yellow-5)" }}>
      <Stack gap="xs">
        <Group gap="xs">
          <IconAlertTriangle color="var(--mantine-color-yellow-6)" />
          <Text fw={600}>Waiting for approval{plan.stale ? " (from an earlier check -- this service is failing right now)" : ""}</Text>
        </Group>
        <Text size="sm">This service asks for access that needs your sign-off on the host before it starts:</Text>
        <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
          {plan.humanRendering}
        </Text>
        {(plan.banners ?? []).map((banner) => (
          <Alert key={banner} color="red" title="Read this first" icon={<IconAlertTriangle />}>
            {banner}
          </Alert>
        ))}
        <Text size="sm" fw={500} mt="xs">
          To approve, run this on the host (it shows exactly what you&apos;re approving and asks to confirm):
        </Text>
        <CopyCommand command={`wanfwctl approve ${plan.serviceId}`} />
      </Stack>
    </Card>
  );
}

function StatusPanel({ status, imageRef }: { status: ServiceStatusDoc | null; imageRef?: string }) {
  if (!status) {
    return (
      <Text size="sm" c="dimmed">
        No status yet -- the next reconcile will report one.
      </Text>
    );
  }
  const c = status.container;
  const cert = status.cert;
  return (
    <Stack>
      {status.lastError && <StageErrorAlert error={status.lastError} color={status.phase === "error" ? "red" : "orange"} title="What's wrong" />}
      <Card withBorder>
        <Table>
          <Table.Tbody>
            <Row label="Container">{c ? `${c.name} · ${c.state}${c.health ? ` · ${c.health}` : ""}` : "not created yet"}</Row>
            {c && <Row label="Image">{imageRef ?? c.image}</Row>}
            {c?.startedAt && <Row label="Started">{`${localTime(c.startedAt)} (${timeAgo(c.startedAt)})`}</Row>}
            {c && c.restartCount > 0 && <Row label="Restarts">{String(c.restartCount)}</Row>}
            {c?.exitCode !== undefined && c.state !== "running" && <Row label="Exit code">{String(c.exitCode)}</Row>}
            <Row label="Certificate">
              {!cert
                ? "—"
                : cert.source === "internal"
                  ? `none trusted yet (waiting for ${cert.preferred ?? "issuance"})`
                  : `${cert.name}${cert.source === "fallback" ? ` (temporarily, until ${cert.preferred} is issued)` : ""}`}
            </Row>
            {cert?.notAfter && <Row label="Cert expires">{`${localTime(cert.notAfter)} (${daysUntil(cert.notAfter)} days)`}</Row>}
            {cert?.renewalError && <Row label="Cert problem">{cert.renewalError}</Row>}
            <Row label="Checked">{timeAgo(status.observedAt)}</Row>
          </Table.Tbody>
        </Table>
      </Card>
    </Stack>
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

function ActivityPanel({ id, runs }: { id: string; runs: RunSummary[] }) {
  const mine = (step: string) => step.includes(`:${id}`) || step.includes(`wanfw_${id}`) || step.includes(`wanfw_svc_${id}`);
  const relevant = runs
    .map((run) => ({ run, steps: run.steps.filter((s) => mine(s.step)), failure: run.serviceErrors.find((e) => e.serviceId === id) }))
    .filter((r) => r.steps.some((s) => (s.result as { changed?: boolean; error?: string } | null)?.changed || (s.result as { error?: string } | null)?.error) || r.failure);
  if (relevant.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        Nothing changed for this service in the last {runs.length} reconcile runs.
      </Text>
    );
  }
  return (
    <Stack>
      {relevant.map(({ run, steps, failure }) => (
        <Card key={run.runCount} withBorder padding="sm">
          <Text size="sm" fw={600}>
            Run #{run.runCount} · {timeAgo(run.completedAt)} · {run.triggers.join(", ")}
          </Text>
          {failure && (
            <Text size="sm" c="red">
              {failure.stage}: {failure.message}
            </Text>
          )}
          <List size="sm" mt={4}>
            {steps
              .filter((s) => (s.result as { changed?: boolean } | null)?.changed || (s.result as { error?: string } | null)?.error)
              .map((s, i) => {
                const result = s.result as { detail?: string; error?: string } | null;
                return (
                  <List.Item key={i}>
                    <code>{s.step}</code> {result?.error ? <Text span c="red">{result.error}</Text> : result?.detail}
                  </List.Item>
                );
              })}
          </List>
        </Card>
      ))}
    </Stack>
  );
}
