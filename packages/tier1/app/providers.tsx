"use client";

import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";

export function Providers({ nonce, children }: { nonce?: string; children: React.ReactNode }) {
  return (
    <MantineProvider defaultColorScheme="auto" getStyleNonce={() => nonce ?? ""}>
      <Notifications position="top-right" />
      {children}
    </MantineProvider>
  );
}
