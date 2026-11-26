import Link from "next/link";
import { Alert, Anchor, Badge, Card, Code, Group, List, ListItem, Stack, Text, Title } from "@mantine/core";
import { CopyCommand } from "../../../components/copy-command";
import { getExposure, getOperatorInfo, type ExposureStatus, type OperatorInfo } from "../../../lib/orch";
import { timeAgo } from "../../../lib/format";

export const dynamic = "force-dynamic";

/**
 * The three things to do outside wanfw (DNS, router, first service), with
 * the router target read LIVE from the orchestrator's exposure status --
 * not just what `wanfwctl init` printed at the time, which goes stale the
 * moment the proxy's address is first known (macvlan) or changes.
 */
export default async function InstructionsPage() {
  let error: string | null = null;
  let info: OperatorInfo | undefined;
  let exposure: ExposureStatus | undefined;
  try {
    [info, exposure] = await Promise.all([getOperatorInfo(), getExposure().catch(() => undefined)]);
  } catch (err) {
    error = `could not reach the orchestrator: ${(err as Error).message}`;
  }

  const liveForwards = (exposure?.forwardInstructions ?? []).filter((line) => !line.includes("<"));
  const dnsLine = info?.instructions.find((line) => /DNS/.test(line));

  return (
    <Stack>
      <Title order={2}>Setup instructions</Title>
      {error && (
        <Alert color="red" title="Orchestrator unreachable">
          {error}
        </Alert>
      )}
      {!info && !error && (
        <Alert color="yellow" title="wanfw isn't set up yet">
          Run <Code>wanfwctl init</Code> on the host.
        </Alert>
      )}

      {info && (
        <>
          <Card withBorder padding="lg">
            <Group justify="space-between" mb="xs">
              <Text fw={600}>1. DNS</Text>
              {info.wanIp && <Badge variant="light">WAN IP {info.wanIp}</Badge>}
            </Group>
            <Text size="sm">{dnsLine ?? `Point DNS: *.${info.domain} A ${info.wanIp ?? "<your WAN IP>"}`}</Text>
            <Text size="xs" c="dimmed" mt="xs">
              One wildcard A record covers every service. Check it with <Code>dig +short anything.{info.domain}</Code>; <Code>wanfwctl doctor</Code> compares it
              with your WAN IP.
            </Text>
          </Card>

          <Card withBorder padding="lg">
            <Group justify="space-between" mb="xs">
              <Text fw={600}>2. Router port forwarding</Text>
              {exposure && (
                <Text size="xs" c="dimmed">
                  {exposure.provider} · proxy {exposure.proxyState ?? "not created"} · checked {timeAgo(exposure.observedAt)}
                </Text>
              )}
            </Group>
            {liveForwards.length > 0 ? (
              <>
                <Text size="sm" mb="xs">
                  Forward these on your router:
                </Text>
                <CopyCommand command={liveForwards.join("\n")} />
                {exposure?.driver === "macvlan" && exposure.actualIp && (
                  <Text size="xs" c="dimmed" mt="xs">
                    {exposure.actualIp} is the proxy&apos;s own LAN address{exposure.pinned ? " (pinned -- it won't change)" : ""}. The Docker host itself can&apos;t
                    reach it; test from another device.
                  </Text>
                )}
              </>
            ) : (
              <Text size="sm">
                {exposure?.driver === "macvlan"
                  ? "The proxy's address isn't known yet -- it appears here once the proxy is up."
                  : `Forward WAN:443 and WAN:80 to this host's LAN IP.${exposure ? "" : " (Live status unavailable.)"}`}
              </Text>
            )}
            {(exposure?.problems ?? []).map((problem) => (
              <Alert key={problem} color="orange" mt="sm" p="xs">
                {problem}
              </Alert>
            ))}
          </Card>

          <Card withBorder padding="lg">
            <Text fw={600} mb="xs">
              3. Add your first service
            </Text>
            <Text size="sm">
              <Anchor component={Link} href="/services/new">
                Add a service
              </Anchor>{" "}
              from a template (Jellyfin, Kavita, Plex) or any image. It gets <Code>https://&lt;name&gt;.{info.domain}</Code> with its own certificate.
            </Text>
            <List size="xs" c="dimmed" mt="xs">
              <ListItem>Services that need host access (bind mounts, devices) wait for <Code>wanfwctl approve</Code> on the host.</ListItem>
              <ListItem>Certificates are issued in the background, usually within a few minutes.</ListItem>
            </List>
          </Card>

          <Text size="xs" c="dimmed">
            Domain {info.domain} · {info.networkProvider} · set up {timeAgo(info.generatedAt)} with <Code>wanfwctl init</Code> (re-run it to change
            anything).
          </Text>
        </>
      )}
    </Stack>
  );
}
