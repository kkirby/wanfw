"use client";

import { useState } from "react";
import { Card, SimpleGrid, Stack, Text, UnstyledButton } from "@mantine/core";
import type { FieldNode } from "../../../../lib/schema-form/types";
import { SERVICE_TEMPLATES, type ServiceTemplate } from "../../../../lib/templates";
import { ServiceFormClient } from "../service-form-client";

export function NewService({ fields, domain }: { fields: FieldNode[]; domain: string }) {
  const [template, setTemplate] = useState<ServiceTemplate | null>(null);
  if (!template) {
    return (
      <Stack>
        <Text c="dimmed">Start from a template -- everything stays editable before you save.</Text>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          {SERVICE_TEMPLATES.map((t) => (
            <UnstyledButton key={t.key} onClick={() => setTemplate(t)}>
              <Card withBorder padding="md" h="100%">
                <Text fw={600}>{t.label}</Text>
                <Text size="sm" c="dimmed">
                  {t.description}
                </Text>
              </Card>
            </UnstyledButton>
          ))}
        </SimpleGrid>
      </Stack>
    );
  }
  return (
    <ServiceFormClient
      key={template.key}
      fields={fields}
      initialSpec={template.spec(domain)}
      initialDisplayName={template.displayName}
      initialServiceId={template.serviceId}
    />
  );
}
