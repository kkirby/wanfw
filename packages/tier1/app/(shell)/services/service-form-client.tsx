"use client";

import { useState, useTransition } from "react";
import { Alert, Button, Card, Group, Stack, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useRouter } from "next/navigation";
import { SchemaForm } from "../../../components/schema-form/SchemaForm";
import type { FieldNode } from "../../../lib/schema-form/types";
import { saveServiceAction } from "./actions";

export interface ServiceFormClientProps {
  serviceId?: string; // undefined = create; id is immutable once set
  fields: FieldNode[];
  initialDisplayName?: string;
  initialSpec: Record<string, unknown>;
  /** Suggested id when creating (from a template). */
  initialServiceId?: string;
}

export function ServiceFormClient({ serviceId, fields, initialDisplayName, initialSpec, initialServiceId }: ServiceFormClientProps) {
  const router = useRouter();
  const creating = !serviceId;
  const [id, setId] = useState(serviceId ?? initialServiceId ?? "");
  const [displayName, setDisplayName] = useState(initialDisplayName ?? "");
  const [spec, setSpec] = useState<Record<string, unknown>>(initialSpec);
  const [errorsByPath, setErrorsByPath] = useState<Record<string, string[]>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent): void {
    event.preventDefault();
    setFormError(null);
    startTransition(async () => {
      let result;
      try {
        result = await saveServiceAction(id, displayName, spec, { create: creating });
      } catch (err) {
        // e.g. the session expired mid-edit -- keep the form as typed.
        setFormError(`Couldn't save: ${(err as Error).message}. Your changes are still here; reload the page in another tab to log in again, then save.`);
        return;
      }
      if (!result.ok) {
        setErrorsByPath(result.errorsByPath ?? {});
        const fieldErrors = Object.keys(result.errorsByPath ?? {}).length;
        const rootErrors = result.errorsByPath?.["(root)"];
        setFormError(
          result.formError ??
            (rootErrors ? rootErrors.join(", ") : `${fieldErrors} field${fieldErrors === 1 ? " needs" : "s need"} attention -- see the highlighted fields below.`),
        );
        return;
      }
      setErrorsByPath({});
      notifications.show({
        color: "teal",
        title: creating ? "Service added" : "Saved",
        message: creating ? `${id} will be deployed within a few seconds.` : "Changes will be applied within a few seconds.",
      });
      if (creating) router.push(`/services/${id}`);
      else router.refresh();
    });
  }

  return (
    <form onSubmit={submit} noValidate>
      <Stack>
        {formError && (
          <Alert color="red" title="Not saved">
            {formError}
          </Alert>
        )}
        <Card withBorder>
          <Stack>
            <TextInput
              label="Service ID"
              description="Lowercase letters, digits and hyphens; used in container and network names. Can't be changed later."
              required
              disabled={!creating}
              value={id}
              onChange={(e) => setId(e.currentTarget.value.toLowerCase())}
            />
            <TextInput label="Display name" value={displayName} onChange={(e) => setDisplayName(e.currentTarget.value)} />
          </Stack>
        </Card>
        <SchemaForm fields={fields} value={spec} onChange={setSpec} errorsByPath={errorsByPath} />
        <Group>
          <Button type="submit" loading={pending} disabled={!id}>
            {creating ? "Add service" : "Save changes"}
          </Button>
          {creating && (
            <Button variant="subtle" onClick={() => router.push("/services")}>
              Cancel
            </Button>
          )}
        </Group>
      </Stack>
    </form>
  );
}
