"use client";

import { Alert, Button, Stack, Text } from "@mantine/core";

/** Any page that throws (most often: the orchestrator is unreachable) lands here instead of Next's generic error page. */
export default function ShellError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <Stack maw={720}>
      <Alert color="red" title="This page couldn't load">
        <Text size="sm">{error.message || "Something went wrong."}</Text>
        <Text size="xs" c="dimmed" mt="xs">
          If the orchestrator is down, check <code>docker logs wanfw-orchestrator</code> on the host, or run <code>wanfwctl doctor</code>.
        </Text>
      </Alert>
      <Button variant="light" onClick={reset} w="fit-content">
        Try again
      </Button>
    </Stack>
  );
}
