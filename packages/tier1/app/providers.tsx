"use client";

import { useState } from "react";
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";

export function Providers({ nonce, children }: { nonce?: string; children: React.ReactNode }) {
  // The CSP (and so the only nonce the browser accepts) comes from the
  // document's ORIGINAL response. Every client-side navigation re-renders
  // the root layout with a fresh per-request nonce; handing that to Mantine
  // made its injected <style> tags carry a nonce the page's CSP rejects --
  // the AppShell lost its layout variables and the navbar covered the page
  // after any router.push or server-action redirect. Keep the first one.
  const [documentNonce] = useState(nonce);
  return (
    <MantineProvider defaultColorScheme="auto" getStyleNonce={() => documentNonce ?? ""}>
      <Notifications position="top-right" />
      {children}
    </MantineProvider>
  );
}
