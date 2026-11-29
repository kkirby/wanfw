"use client";

import Link from "next/link";
import { Alert, Anchor, Badge, Card, Group, SimpleGrid, Stack, Table, Text, ThemeIcon, Title } from "@mantine/core";
import {
  IconAlertTriangle,
  IconCertificate,
  IconCircleCheck,
  IconCircleX,
  IconClock,
  IconDownload,
  IconPlugConnected,
  IconRouter,
  IconShieldLock,
} from "@tabler/icons-react";
import type { Overview, OverviewService } from "../../lib/overview";
import { useLivePoll } from "../../lib/use-live-poll";
import { daysUntil, localTime, timeAgo } from "../../lib/format";
import { PHASE_COLOR, StageErrorAlert } from "../../components/error-alert/ErrorAlert";
import { CopyCommand } from "../../components/copy-command";

export function OverviewLive({ initial }: { initial: Overview }) {
  const { data, problem } = useLivePoll<Overview>("/api/overview", initial);
  return (
    <Stack gap="lg">
      <Title order={2}>Overview</Title>
      {problem === "session-expired" && (
        <Alert color="yellow" title="Your session expired">
          This page has stopped updating. <Anchor href="/login">Log in again</Anchor>.
        </Alert>
      )}
      {(problem === "unreachable" || data.unreachable) && (
        <Alert color="red" icon={<IconPlugConnected />} title="Orchestrator unreachable">
          {data.unreachable ?? "The last update failed; showing what was known before."} Check the orchestrator container (
          <code>docker logs wanfw-orchestrator</code>).
        </Alert>
      )}
      <HealthBanner data={data} />
      {data.pendingApprovals > 0 && (
        <Alert color="yellow" icon={<IconShieldLock />} title={`${data.pendingApprovals} service(s) waiting for approval`}>
          They won&apos;t start until approved on the host. <Anchor component={Link} href="/approvals">See what they ask for</Anchor>.
        </Alert>
      )}
      {data.updatesAvailable > 0 && (
        <Alert color="blue" icon={<IconDownload />} title={`${data.updatesAvailable} service${data.updatesAvailable === 1 ? " has an update" : "s have updates"} waiting`}>
          Open {data.updatesAvailable === 1 ? "it" : "one"} below to install, or run <code>wanfwctl updates</code> on the host. Services set to automatic install theirs on their own.
        </Alert>
      )}
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <ExposureCard data={data} />
        <CertsCard data={data} />
      </SimpleGrid>
      <ServicesGrid services={data.services} />
    </Stack>
  );
}

function HealthBanner({ data }: { data: Overview }) {
  const f = data.framework;
  if (!f) return null;
  const icon =
    f.phase === "live" ? <IconCircleCheck /> : f.phase === "error" ? <IconCircleX /> : f.phase === "pending-init" ? <IconClock /> : <IconAlertTriangle />;
  const headline: Record<string, string> = {
    live: "Everything is reconciled",
    degraded: "Running, with problems",
    error: "Reconciling is failing",
    "pending-init": "Not set up yet",
    reconciling: "Reconciling",
  };
  return (
    <Card withBorder padding="lg">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Group wrap="nowrap">
          <ThemeIcon size={42} radius="xl" color={PHASE_COLOR[f.phase] ?? "gray"} variant="light">
            {icon}
          </ThemeIcon>
          <div>
            <Text fw={700} size="lg">
              {headline[f.phase] ?? f.phase}
            </Text>
            <Text size="sm" c="dimmed">
              Last reconcile {timeAgo(f.lastRunAt)}
              {f.runCount !== undefined ? ` · run #${f.runCount}` : ""}
              {f.lastTrigger ? ` · triggered by ${f.lastTrigger}` : ""}
              {f.serviceErrorCount ? ` · ${f.serviceErrorCount} service(s) failing` : ""}
            </Text>
          </div>
        </Group>
        <Badge color={PHASE_COLOR[f.phase] ?? "gray"} size="lg">
          {f.phase}
        </Badge>
      </Group>
      {f.phase === "pending-init" && (
        <Text size="sm" mt="md">
          Run <code>wanfwctl init</code> on the host to configure your domain, DNS provider, and network.
        </Text>
      )}
      {f.lastError && (
        <Stack mt="md">
          <StageErrorAlert error={f.lastError} color={f.phase === "error" ? "red" : "orange"} title={f.phase === "error" ? "Error" : "What's wrong"} />
        </Stack>
      )}
    </Card>
  );
}

function ExposureCard({ data }: { data: Overview }) {
  const x = data.exposure;
  return (
    <Card withBorder padding="lg">
      <Group gap="xs" mb="sm">
        <IconRouter size={20} />
        <Text fw={600}>Reachability</Text>
      </Group>
      {!x ? (
        <Text size="sm" c="dimmed">
          Not observed yet -- the first reconcile hasn&apos;t reached the proxy.
        </Text>
      ) : (
        <Stack gap="xs">
          <Text size="sm">
            {x.provider ?? "no network provider"}
            {x.driver ? ` · ${x.driver}${x.parent ? ` on ${x.parent}` : ""}` : ""} · proxy {x.proxyState ?? "missing"}
          </Text>
          {/* On a bridge network the proxy's address is Docker-internal and means nothing to the router; only a macvlan address is a forward target. */}
          {x.actualIp && x.driver === "macvlan" && (
            <Group gap="xs">
              <Text size="sm">Proxy address</Text>
              <Badge variant="light" size="lg">
                {x.actualIp}
              </Badge>
              {x.pinned ? (
                <Badge color="teal" variant="light">
                  pinned
                </Badge>
              ) : (
                <Badge color="yellow" variant="light">
                  not pinned yet
                </Badge>
              )}
            </Group>
          )}
          {x.forwardInstructions.length > 0 && (
            <>
              <Text size="sm" fw={500} mt="xs">
                Forward these on your router:
              </Text>
              <CopyCommand command={x.forwardInstructions.join("\n")} />
            </>
          )}
          {x.driver === "macvlan" && x.actualIp && (
            <Text size="xs" c="dimmed">
              The wanfw host itself can&apos;t reach {x.actualIp} (macvlan limitation) -- test from another device.
            </Text>
          )}
          {x.problems.map((p) => (
            <Alert key={p} color="orange" p="xs">
              {p}
            </Alert>
          ))}
        </Stack>
      )}
    </Card>
  );
}

function CertsCard({ data }: { data: Overview }) {
  const certs = data.certs.filter((c) => !c.renewal?.unreferencedSince);
  return (
    <Card withBorder padding="lg">
      <Group justify="space-between" mb="sm">
        <Group gap="xs">
          <IconCertificate size={20} />
          <Text fw={600}>Certificates</Text>
        </Group>
        <Anchor component={Link} href="/certs" size="sm">
          Details
        </Anchor>
      </Group>
      {certs.length === 0 ? (
        <Text size="sm" c="dimmed">
          None issued yet.
        </Text>
      ) : (
        <Table>
          <Table.Tbody>
            {certs.map((c) => {
              const notAfter = c.meta?.notAfter;
              const failing = (c.renewal?.consecutiveFailures ?? 0) > 0;
              return (
                <Table.Tr key={c.name}>
                  <Table.Td>
                    <Text size="sm">{c.name}</Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm" c="dimmed" title={localTime(notAfter)}>
                      {notAfter ? `${daysUntil(notAfter)} days left` : "—"}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Badge color={failing ? "red" : "green"} variant="light">
                      {failing ? "failing" : "ok"}
                    </Badge>
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      )}
    </Card>
  );
}

function ServicesGrid({ services }: { services: OverviewService[] }) {
  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Title order={3}>Services</Title>
        <Anchor component={Link} href="/services/new">
          Add service
        </Anchor>
      </Group>
      {services.length === 0 ? (
        <Card withBorder padding="lg">
          <Text size="sm" c="dimmed">
            No services yet. <Anchor component={Link} href="/services/new">Add your first one</Anchor> -- there are templates for Jellyfin, Kavita and Plex.
          </Text>
        </Card>
      ) : (
        <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }}>
          {services.map((s) => {
            const phase = s.status?.phase ?? "pending";
            return (
              <Card key={s.id} withBorder padding="md" component={Link} href={`/services/${s.id}`}>
                <Group justify="space-between" mb={4} wrap="nowrap">
                  <Text fw={600} truncate>
                    {s.displayName ?? s.id}
                  </Text>
                  <Badge color={PHASE_COLOR[phase] ?? "gray"}>{phase}</Badge>
                </Group>
                <Text size="sm" c="dimmed" truncate>
                  {s.hostname ?? "no hostname"}
                </Text>
                <Group gap={6} mt="xs">
                  {s.status?.container && (
                    <Badge variant="outline" color="gray" size="sm">
                      container {s.status.container.state}
                    </Badge>
                  )}
                  {s.status?.cert && (
                    <Badge variant="outline" size="sm" color={s.status.cert.source === "internal" ? "orange" : "teal"}>
                      {s.status.cert.source === "internal" ? "no trusted cert" : "trusted cert"}
                    </Badge>
                  )}
                  {(s.update?.summary === "update-available" || s.update?.summary === "waiting-for-window") && (
                    <Badge variant="light" size="sm" color="blue">
                      update available
                    </Badge>
                  )}
                  {(s.update?.summary === "downloading" || s.update?.summary === "updating") && (
                    <Badge variant="light" size="sm" color="violet">
                      updating
                    </Badge>
                  )}
                </Group>
                {s.status?.lastError && (
                  <Text size="xs" c={phase === "error" ? "red" : "orange"} mt="xs" lineClamp={2}>
                    {s.status.lastError.message}
                  </Text>
                )}
              </Card>
            );
          })}
        </SimpleGrid>
      )}
    </Stack>
  );
}
