import Link from "next/link";
import { Alert, Anchor, Badge, Card, Group, Stack, Text, Title } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { listGatedPlans } from "../../../lib/orch";
import { CopyCommand } from "../../../components/copy-command";

export const dynamic = "force-dynamic";

export const metadata = { title: "Approvals · wanfw" };

/**
 * Approvals (ADR-6): read-only on purpose. tier1 can be compromised from
 * the LAN, so it can never grant host access itself -- each pending plan
 * shows exactly what it asks for, any root-equivalent warning, and the one
 * command to run on the host, which shows the same rendering and asks to
 * confirm before approving exactly that.
 */
export default async function ApprovalsPage() {
  let error: string | null = null;
  let plans: Awaited<ReturnType<typeof listGatedPlans>> = [];
  try {
    plans = await listGatedPlans();
  } catch (err) {
    error = `could not reach the orchestrator: ${(err as Error).message}`;
  }
  const pending = plans.filter((p) => !p.approved);
  const approved = plans.filter((p) => p.approved);

  return (
    <Stack>
      <Title order={2}>Approvals</Title>
      <Text c="dimmed" size="sm">
        Services that ask for host access -- bind mounts, devices, host networking, extra capabilities, privileged mode -- wait here until you approve
        them on the host. Changing those settings later asks again.
      </Text>
      {error && (
        <Alert color="red" title="Orchestrator unreachable">
          {error}
        </Alert>
      )}
      {pending.length === 0 ? (
        <Card withBorder padding="lg">
          <Text c="dimmed" size="sm">
            Nothing is waiting for approval.
          </Text>
        </Card>
      ) : (
        pending.map((plan) => (
          <Card key={plan.projectionHash} withBorder padding="lg">
            <Stack gap="xs">
              <Group gap="xs">
                <Anchor component={Link} href={`/services/${plan.serviceId}`} fw={600}>
                  {plan.serviceId}
                </Anchor>
                <Badge color="yellow">waiting for approval</Badge>
                {plan.stale && <Badge color="gray">from an earlier check</Badge>}
              </Group>
              <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
                {plan.humanRendering}
              </Text>
              {(plan.banners ?? []).map((banner) => (
                <Alert key={banner} color="red" title="Read this first" icon={<IconAlertTriangle />}>
                  {banner}
                </Alert>
              ))}
              <Text size="sm" fw={500} mt="xs">
                Run on the host:
              </Text>
              <CopyCommand command={`wanfwctl approve ${plan.serviceId}`} />
            </Stack>
          </Card>
        ))
      )}
      {approved.length > 0 && (
        <Card withBorder padding="lg">
          <Text fw={600} mb="xs">
            Approved
          </Text>
          <Stack gap={4}>
            {approved.map((plan) => (
              <Text key={plan.projectionHash} size="sm">
                <Anchor component={Link} href={`/services/${plan.serviceId}`}>
                  {plan.serviceId}
                </Anchor>{" "}
                <Text span c="dimmed" size="xs">
                  -- revoke on the host with <code>wanfwctl plan revoke {plan.projectionHash}</code>
                </Text>
              </Text>
            ))}
          </Stack>
        </Card>
      )}
    </Stack>
  );
}
