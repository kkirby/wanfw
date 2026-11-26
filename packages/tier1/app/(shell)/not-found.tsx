import Link from "next/link";
import { Anchor, Stack, Text, Title } from "@mantine/core";

export default function NotFound() {
  return (
    <Stack>
      <Title order={2}>Not found</Title>
      <Text>
        Nothing here. <Anchor component={Link} href="/">Back to the overview</Anchor>.
      </Text>
    </Stack>
  );
}
