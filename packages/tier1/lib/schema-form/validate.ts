import { createAjv } from "@wanfw/core-schemas";
import type { JsonSchemaLike } from "./types.js";

export interface FormValidationResult {
  valid: boolean;
  errorsByPath: Record<string, string[]>;
}

/**
 * Validates a draft document against a JSON Schema (typically the composed
 * schema's `service` anchor from `wanfw_status/schema.json`) and maps Ajv's
 * `instancePath`s (e.g. "/deploy/mounts/0/target") to the renderer's own
 * dot-path convention (e.g. "deploy.mounts.0.target") so field-level error
 * display is a simple lookup. Client-side validation is UX only (§5.5) --
 * the orchestrator's own `POST /validate` (T3.2) remains authoritative;
 * this exists purely to surface errors on the right fields before submit.
 */
export function validateDocument(schema: JsonSchemaLike, data: unknown): FormValidationResult {
  // A fresh Ajv instance per call: the composed schema (§5.5) is assembled
  // dynamically per request and may carry the same $id across calls (it's
  // cloned from the static core service schema), which a shared/cached Ajv
  // registry would reject as a duplicate on the second compile.
  const validateFn = createAjv().compile(schema as object);
  const valid = validateFn(data);
  const errorsByPath: Record<string, string[]> = {};
  if (!valid) {
    for (const err of validateFn.errors ?? []) {
      const base = err.instancePath.replace(/^\//, "").replace(/\//g, ".");
      // Ajv reports a missing property at its PARENT's path ("must have
      // required property 'image'" at "/deploy"), and an unknown property
      // likewise -- attach those to the field itself, where the form can
      // actually show them; everything else stays at its own path.
      const params = err.params as { missingProperty?: string; additionalProperty?: string };
      const child = err.keyword === "required" ? params.missingProperty : err.keyword === "additionalProperties" ? params.additionalProperty : undefined;
      const path = (child ? (base ? `${base}.${child}` : child) : base) || "(root)";
      const minLength = err.keyword === "minLength" && (err.params as { limit?: number }).limit === 1;
      const message =
        err.keyword === "required" || minLength
          ? "is required"
          : err.keyword === "additionalProperties"
            ? "isn't a recognized setting"
            : err.message ?? "invalid";
      errorsByPath[path] ??= [];
      if (!errorsByPath[path].includes(message)) errorsByPath[path].push(message);
    }
  }
  return { valid: Boolean(valid), errorsByPath };
}
