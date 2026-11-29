"use server";

import { redirect } from "next/navigation";
import { applyServiceUpdate, checkServiceUpdate, getComposedSchema } from "../../../lib/orch";
import { deleteServiceDoc, readServiceDoc, writeServiceDoc, SERVICE_ID_RE } from "../../../lib/desired-write";

/** Ids that collide with routes (`/services/new`). */
const RESERVED_IDS = new Set(["new"]);
import { validateDocument } from "../../../lib/schema-form/validate";
import type { JsonSchemaLike } from "../../../lib/schema-form/types";

export interface SaveServiceResult {
  ok: boolean;
  errorsByPath?: Record<string, string[]>;
  formError?: string;
}

/**
 * Create/edit a service (§10.1, §5.6 write-back): validates the draft
 * against the composed schema (Ajv, client-UX-only per §5.5 -- the
 * orchestrator's own VALIDATE stage remains the real authority), then
 * atomically writes wanfw_desired/services/<id>.json and nudges the
 * reconciler. `plugin` is filled in from the composed schema's currently
 * bound deploy plugin -- the form itself never asks the operator to name it.
 */
export async function saveServiceAction(
  id: string,
  displayName: string,
  spec: Record<string, unknown>,
  options: { create?: boolean } = {},
): Promise<SaveServiceResult> {
  if (!SERVICE_ID_RE.test(id)) {
    return { ok: false, formError: "service id must be lowercase letters, digits and hyphens, starting with a letter or digit" };
  }
  if (RESERVED_IDS.has(id)) {
    return { ok: false, formError: `'${id}' is reserved -- pick another service id` };
  }
  // Creating must never silently overwrite an existing service.
  if (options.create && (await readServiceDoc(id))) {
    return { ok: false, formError: `a service named '${id}' already exists -- open it from the Services list to edit it` };
  }

  const composed = await getComposedSchema();
  if (!composed) {
    return { ok: false, formError: "could not reach the orchestrator to fetch the composed schema" };
  }
  if (!composed.boundDeployPluginId) {
    return { ok: false, formError: "no deploy plugin is currently trusted/bound -- trust one first" };
  }

  const deploy = { ...(spec.deploy as Record<string, unknown> | undefined), plugin: composed.boundDeployPluginId };
  const draft = { ...spec, deploy };

  const result = validateDocument(composed.service as JsonSchemaLike, draft);
  if (!result.valid) {
    return { ok: false, errorsByPath: result.errorsByPath };
  }

  await writeServiceDoc(id, draft, displayName || undefined);
  return { ok: true };
}

export async function deleteServiceAction(id: string, removeVolumes: boolean): Promise<void> {
  if (!SERVICE_ID_RE.test(id)) throw new Error(`invalid service id '${id}'`);
  await deleteServiceDoc(id, { removeVolumes });
  redirect("/services");
}

export interface UpdateActionResult {
  ok: boolean;
  message: string;
}

/** "Check now" on a service's Status tab. */
export async function checkServiceUpdateAction(id: string): Promise<UpdateActionResult> {
  if (!SERVICE_ID_RE.test(id)) return { ok: false, message: "invalid service id" };
  try {
    const res = await checkServiceUpdate(id);
    if (res.status !== 200) return { ok: false, message: (res.body as { message?: string } | undefined)?.message ?? `check failed (HTTP ${res.status})` };
    const service = (res.body as { service?: { summary?: string; checkError?: string } }).service;
    if (service?.summary === "check-failed") return { ok: false, message: service.checkError ?? "the check failed" };
    if (service?.summary === "update-available" || service?.summary === "waiting-for-window") return { ok: true, message: "A newer version is available." };
    return { ok: true, message: "Up to date." };
  } catch (err) {
    return { ok: false, message: `couldn't reach the orchestrator: ${(err as Error).message}` };
  }
}

/** "Update now": installs only the update the checker already found. */
export async function applyServiceUpdateAction(id: string): Promise<UpdateActionResult> {
  if (!SERVICE_ID_RE.test(id)) return { ok: false, message: "invalid service id" };
  try {
    const res = await applyServiceUpdate(id);
    const body = res.body as { result?: string; detail?: string; message?: string } | undefined;
    if (res.status === 202) return { ok: true, message: "Downloading the new version; this page shows when it's installed." };
    if (res.status !== 200) return { ok: false, message: body?.message ?? `update failed (HTTP ${res.status})` };
    if (body?.result === "up-to-date") return { ok: true, message: "Already up to date." };
    return { ok: true, message: "Installing: the container is being recreated and watched for 10 minutes." };
  } catch (err) {
    return { ok: false, message: `couldn't reach the orchestrator: ${(err as Error).message}` };
  }
}
