import { Alert, Stack, Title } from "@mantine/core";
import { notFound } from "next/navigation";
import { getComposedSchema, getServiceStatus, listGatedPlans, listRuns } from "../../../../lib/orch";
import { readServiceDoc, SERVICE_ID_RE } from "../../../../lib/desired-write";
import { buildFieldTree } from "../../../../lib/schema-form/build-field-tree";
import type { JsonSchemaLike } from "../../../../lib/schema-form/types";
import { ServiceDetail } from "./service-detail";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  return { title: `${(await params).id} · wanfw` };
}

export default async function ServicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!SERVICE_ID_RE.test(id)) notFound();
  const doc = await readServiceDoc(id);
  if (!doc) notFound();

  const [composed, status, plans, runs] = await Promise.all([
    getComposedSchema().catch(() => undefined),
    getServiceStatus(id).catch(() => undefined),
    listGatedPlans().catch(() => []),
    listRuns(20).catch(() => []),
  ]);
  if (!composed) {
    return (
      <Stack>
        <Title order={2}>{doc.metadata.displayName ?? id}</Title>
        <Alert color="red" title="Orchestrator unreachable">
          Could not fetch the service schema. Check <code>docker logs wanfw-orchestrator</code> on the host.
        </Alert>
      </Stack>
    );
  }

  const fields = buildFieldTree(composed.service as JsonSchemaLike).map((f) =>
    f.path === "deploy" && f.kind === "object" ? { ...f, fields: f.fields.filter((sub) => sub.path !== "plugin") } : f,
  );
  const expose = doc.spec.expose as { hostname?: string } | undefined;

  return (
    <ServiceDetail
      id={id}
      displayName={doc.metadata.displayName}
      hostname={expose?.hostname}
      initialStatus={status ?? null}
      initialPlan={plans.find((p) => p.serviceId === id) ?? null}
      runs={runs}
      fields={fields}
      spec={doc.spec}
    />
  );
}
