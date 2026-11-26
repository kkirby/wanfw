"use client";

import { AppShell, Burger, Divider, Group, NavLink, Text, Title } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  IconActivityHeartbeat,
  IconBox,
  IconCertificate,
  IconFileText,
  IconKey,
  IconLayoutDashboard,
  IconListCheck,
  IconPlug,
  IconSettings,
  IconShieldLock,
  IconStethoscope,
} from "@tabler/icons-react";
import { LogoutButton } from "./logout-button";

const PRIMARY = [
  { href: "/", label: "Overview", icon: IconLayoutDashboard },
  { href: "/services", label: "Services", icon: IconBox },
  { href: "/approvals", label: "Approvals", icon: IconShieldLock },
  { href: "/certs", label: "Certificates", icon: IconCertificate },
];

const SETTINGS = [
  { href: "/framework", label: "Framework", icon: IconSettings },
  { href: "/plugins", label: "Plugins", icon: IconPlug },
  { href: "/secrets", label: "Secrets", icon: IconKey },
  { href: "/diagnostics", label: "Diagnostics", icon: IconStethoscope },
  { href: "/audit", label: "Audit log", icon: IconListCheck },
  { href: "/instructions", label: "Setup instructions", icon: IconFileText },
];

function isActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

export default function ShellLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [opened, { toggle, close }] = useDisclosure();
  const item = (entry: (typeof PRIMARY)[number]) => (
    <NavLink
      key={entry.href}
      component={Link}
      href={entry.href}
      label={entry.label}
      leftSection={<entry.icon size={18} stroke={1.6} />}
      active={isActive(pathname, entry.href)}
      onClick={close}
    />
  );

  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 230, breakpoint: "sm", collapsed: { mobile: !opened } }} padding="md">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Toggle navigation" />
            <IconActivityHeartbeat size={22} />
            <Title order={4}>wanfw</Title>
          </Group>
          <LogoutButton />
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs">
        {PRIMARY.map(item)}
        <Divider my="sm" />
        <Text size="xs" c="dimmed" px="sm" mb={4}>
          Settings
        </Text>
        {SETTINGS.map(item)}
      </AppShell.Navbar>
      <AppShell.Main>{children}</AppShell.Main>
    </AppShell>
  );
}
