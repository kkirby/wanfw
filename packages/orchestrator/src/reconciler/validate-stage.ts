import type { StateStore } from "../state-store/store.js";
import type { DesiredState } from "../desired-state/index.js";
import { validateContainerSpec, loadGrantsForPlugin, type ContainerSpec } from "../validate/index.js";
import { recordServiceError, serviceFailed, type NamedStage, type ReconcileRunContext, type StageResult } from "./types.js";
import type { PlanGraph } from "./plan-stage.js";
import { effectiveUpdatePolicy } from "../updates/policy.js";

export interface ValidateStageDeps {
  store: StateStore;
}

function boundDeployPluginId(desiredState: DesiredState, serviceId: string): string | undefined {
  const service = desiredState.services.get(serviceId);
  const deploy = service?.spec.deploy as { plugin?: string } | undefined;
  return deploy?.plugin;
}

/**
 * VALIDATE stage (§7 VALIDATE, T3.6): field-level capability check of
 * every service's deploy plan (from PLAN's `servicePlans`) against the
 * emitting plugin's *stored* grants -- the confused-deputy defense (ADR-4):
 * a plugin can be trusted and honest and still emit a plan the operator
 * never authorized, because the plan reflects config a compromised tier1
 * could have written. The grant scope, not plugin trust, is what stops it.
 */
export function buildValidateStage(deps: ValidateStageDeps): NamedStage {
  return {
    name: "validate",
    run: async (ctx: ReconcileRunContext): Promise<StageResult> => {
      const desiredState = ctx.desiredState as DesiredState | undefined;
      const planGraph = ctx.planGraph as PlanGraph | undefined;
      if (!desiredState || !planGraph) {
        return { ok: true }; // nothing planned yet (pre-init, or PLAN produced nothing)
      }

      const classifications: Record<string, { tier: string; projectionHash?: string }> = {};

      // Per service: a violation fails only that service (it gets no
      // classification, and EXECUTE deploys nothing without one).
      for (const [serviceId, servicePlan] of Object.entries(planGraph.servicePlans)) {
        if (serviceFailed(ctx, serviceId)) continue;
        const pluginId = boundDeployPluginId(desiredState, serviceId);
        if (!pluginId) {
          recordServiceError(ctx, { serviceId, stage: "validate", message: "no deploy plugin bound" });
          continue;
        }
        const grants = loadGrantsForPlugin(deps.store, pluginId);
        const policy = effectiveUpdatePolicy(
          desiredState.services.get(serviceId)?.spec.updates,
          (desiredState.framework?.spec as { updates?: unknown } | undefined)?.updates,
        );
        const result = validateContainerSpec(serviceId, servicePlan as ContainerSpec, grants, { autoUpdate: policy.mode === "auto" });

        if (!result.ok) {
          const [first, ...rest] = result.violations;
          recordServiceError(ctx, {
            serviceId,
            stage: "validate",
            plugin: pluginId,
            message: `${first!.message}${rest.length > 0 ? ` (and ${rest.length} more violation${rest.length > 1 ? "s" : ""})` : ""}`,
          });
          continue;
        }

        classifications[serviceId] = { tier: result.tier, projectionHash: result.projectionHash };
      }

      ctx.validation = classifications;
      return { ok: true };
    },
  };
}
