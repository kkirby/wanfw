import { randomUUID } from "node:crypto";
import type { StateStore } from "../state-store/store.js";
import type { DesiredState } from "../desired-state/index.js";
import type { ContainerSpec, MountSpec } from "../validate/index.js";
import { recordServiceError, serviceFailed, type NamedStage, type ReconcileRunContext, type StageResult } from "./types.js";
import type { PlanGraph } from "./plan-stage.js";
import type { GatedService } from "./gate-stage.js";
import type { DockerClient } from "../execute/docker-client.js";
import { ensureNetwork, ensureVolume, ensureContainer, ensureExposureNetwork, connect, disconnect, type StepResult } from "../execute/ensure.js";
import { applyProxyConfig, type AppliedProxyConfig } from "../execute/proxy.js";
import { resolveServiceImage } from "../updates/pins.js";
import { effectiveUpdatePolicy, type UpdatePolicy } from "../updates/policy.js";

/** StateStore meta key remembering the last successfully applied proxy config (hash + container id). */
const LAST_APPLIED_PROXY_CONFIG_KEY = "proxy.lastAppliedConfig";
import {
  buildProxyContainerSpec,
  proxyNetworksFrom,
  exposureNetworkDriverOptions,
  resolveProxyPin,
  PROXY_CONTAINER_NAME,
  type NetworkPlanLike,
} from "../execute/proxy-container.js";

export interface ExecuteStageDeps {
  store: StateStore;
  docker: DockerClient;
  proxycfgDir: string;
  /** Real Docker volume names for the proxy container's certs/proxycfg mounts (T4.7) -- see `buildProxyContainerSpec`'s own comment for why these aren't the bare `wanfw_certs`/`wanfw_proxycfg` literals. */
  certsVolumeName: string;
  proxycfgVolumeName: string;
  /** Filled every run with what the image updater should look after. */
  imageTargets?: ImageTargetsHolder;
}

/** A deployed service, as the image updater sees it. */
export interface ImageTarget {
  serviceId: string;
  /** The image name the service asks for, e.g. `linuxserver/jellyfin:latest`. */
  ref: string;
  containerName: string;
  policy: UpdatePolicy;
}

export interface ImageTargetsHolder {
  /** Services whose container EXECUTE manages (not parked, not failing before EXECUTE ever ran them). */
  targets: Map<string, ImageTarget>;
  /** Every service in desired state, including ones whose doc failed to load -- the updater forgets only services gone from here. */
  serviceIds: Set<string>;
  /** False until the first EXECUTE has run. */
  ready: boolean;
}

function serviceNetworkName(serviceId: string): string {
  return `wanfw_svc_${serviceId}`;
}

function namedVolumes(serviceId: string, spec: ContainerSpec): MountSpec[] {
  return (spec.mounts ?? []).filter((m): m is MountSpec => m.type === "volume" && m.source.startsWith(`wanfw_${serviceId}`));
}

/**
 * EXECUTE stage (§7, T3.8): for each service whose plan is not blocked on
 * an unmet approval (GATE), runs the ordered primitive sequence -- ensure
 * network -> ensure volume(s) -> ensure container -> connect -> (proxy
 * config write + reload, once a route set exists) -- journaling every step
 * `(planId, step, result)` before moving to the next. Each `ensure*`
 * primitive is independently idempotent (ADR-9 confighash comparison), so
 * a crash mid-plan simply leaves some steps journaled and some not; the
 * next reconcile re-derives the same plan from desired state and every
 * `ensure*` call converges from wherever Docker's actual state landed --
 * no replay bookkeeping, no resume-from-step logic.
 */
export function buildExecuteStage(deps: ExecuteStageDeps): NamedStage {
  return {
    name: "execute",
    run: async (ctx: ReconcileRunContext): Promise<StageResult> => {
      const desiredState = ctx.desiredState as DesiredState | undefined;
      const planGraph = ctx.planGraph as PlanGraph | undefined;
      const gateSnapshot = ctx.gateSnapshot as Map<string, GatedService> | undefined;
      if (!desiredState?.framework || !planGraph) {
        return { ok: true };
      }

      const planId = randomUUID();
      const journal = (step: string, payload: unknown, result: StepResult | { error: string }) => {
        deps.store.appendJournal({
          plan_id: planId,
          step,
          payload_json: JSON.stringify(payload),
          result: JSON.stringify(result),
          ts: new Date().toISOString(),
        });
      };

      const validation = ctx.validation as Record<string, unknown> | undefined;
      const frameworkUpdates = (desiredState.framework.spec as { updates?: unknown }).updates;
      const previousTargets = deps.imageTargets?.targets ?? new Map<string, ImageTarget>();
      const targets = new Map<string, ImageTarget>();
      // Which services exist goes to the update job *before* any new pin is
      // written below: the job forgets the pins of services that aren't in
      // this set, and it runs on its own timer, so it can run while this loop
      // is still creating containers.
      if (deps.imageTargets) {
        deps.imageTargets.serviceIds = new Set([...desiredState.services.keys(), ...((ctx.unloadableServiceIds as Set<string> | undefined) ?? [])]);
      }
      for (const [serviceId, rawSpec] of Object.entries(planGraph.servicePlans)) {
        // Fail closed: deploy only what VALIDATE classified. A service that
        // failed any earlier stage this run has no classification and is
        // skipped (its existing container, if any, is left as it was).
        if (serviceFailed(ctx, serviceId) || (validation && !validation[serviceId])) {
          journal(`skip:${serviceId}`, {}, { step: "skip", changed: false, detail: "failed an earlier stage this run" });
          const previous = previousTargets.get(serviceId);
          if (previous) targets.set(serviceId, previous);
          continue;
        }
        const gate = gateSnapshot?.get(serviceId);
        if (gate && !gate.approved) {
          journal(`skip:${serviceId}`, {}, { step: "skip", changed: false, detail: "parked pending approval" });
          continue;
        }

        const spec = rawSpec as ContainerSpec;
        const removeVolumesOnDelete = Boolean(
          (desiredState.services.get(serviceId)?.spec.expose as { removeVolumesOnDelete?: boolean } | undefined)?.removeVolumesOnDelete,
        );
        try {
          const netResult = await ensureNetwork(deps.docker, serviceNetworkName(serviceId), { service: serviceId, plan: planId });
          journal(netResult.step, { serviceId }, netResult);

          for (const vol of namedVolumes(serviceId, spec)) {
            const volResult = await ensureVolume(deps.docker, vol.source, { service: serviceId, plan: planId, removeVolumesOnDelete });
            journal(volResult.step, { serviceId, volume: vol.source }, volResult);
          }

          const specWithPrimaryNetwork: ContainerSpec = {
            ...spec,
            networks: spec.networks && spec.networks.length > 0 ? spec.networks : [serviceNetworkName(serviceId)],
          };
          const containerName = `wanfw_${serviceId}`;
          const resolved = await resolveServiceImage({ store: deps.store, docker: deps.docker }, serviceId, spec.image, containerName);
          if (resolved.pinned) {
            journal(`pinImage:${serviceId}`, { serviceId, ref: spec.image }, {
              step: `pinImage:${serviceId}`,
              changed: true,
              detail: `${resolved.pinned} ${spec.image} as ${resolved.pin.image_id.slice(7, 19)}`,
            });
          }
          targets.set(serviceId, {
            serviceId,
            ref: spec.image,
            containerName,
            policy: effectiveUpdatePolicy(desiredState.services.get(serviceId)?.spec.updates, frameworkUpdates),
          });
          const containerResult = await ensureContainer(
            deps.docker,
            containerName,
            specWithPrimaryNetwork,
            { service: serviceId, plan: planId },
            undefined,
            resolved.image,
          );
          journal(containerResult.step, { serviceId }, containerResult);

          for (const networkName of specWithPrimaryNetwork.networks ?? []) {
            const connectResult = await connect(deps.docker, containerName, networkName);
            journal(connectResult.step, { serviceId, networkName }, connectResult);
          }
        } catch (err) {
          // This service only: record it and carry on with the rest.
          const message = (err as Error).message;
          journal(`error:${serviceId}`, { serviceId }, { error: message });
          recordServiceError(ctx, { serviceId, stage: "execute", message });
        }
      }

      if (deps.imageTargets) {
        deps.imageTargets.targets = targets;
        deps.imageTargets.ready = true;
      }

      // Core-emitted proxy (§8.4, ADR-9): ensure the exposure network and the
      // managed wanfw-proxy container itself exist, then attach it to every
      // service network that actually exists, before ever attempting a
      // config write/reload against it.
      if (planGraph.networkPlan) {
        const networkPlan = planGraph.networkPlan as NetworkPlanLike;
        const { exposureNetwork, hostPorts } = proxyNetworksFrom(networkPlan, []);
        if (exposureNetwork) {
          try {
            const lanSubnet = (desiredState.framework.spec.network as { macvlan?: { subnet?: string } } | undefined)?.macvlan?.subnet;
            const driverOptions = exposureNetworkDriverOptions(networkPlan, exposureNetwork, lanSubnet);
            const pin = resolveProxyPin(deps.store, networkPlan, exposureNetwork, driverOptions);
            const exposureNetResult = await ensureExposureNetwork(
              deps.docker,
              exposureNetwork,
              { plan: planId },
              driverOptions,
              PROXY_CONTAINER_NAME,
            );
            journal(exposureNetResult.step, {}, exposureNetResult);

            // The proxy's own spec names ONLY the exposure network: service
            // networks are attached/detached below instead of being part of
            // its confighash. They used to be in the spec, so adding or
            // removing any service recreated the proxy -- dropping every
            // service's traffic for the restart, and (before pinning) giving
            // it a fresh address each time.
            const proxySpec = buildProxyContainerSpec(exposureNetwork, [], hostPorts, deps.certsVolumeName, deps.proxycfgVolumeName);
            const proxyResult = await ensureContainer(
              deps.docker,
              PROXY_CONTAINER_NAME,
              proxySpec,
              { plan: planId, core: true },
              pin,
            );
            journal(proxyResult.step, {}, proxyResult);

            // Join only service networks that EXIST: a service parked
            // pending approval never had its network created, and naming it
            // here used to fail the connect, abort EXECUTE, and leave every
            // service sorted after it unreachable until the approval landed.
            const wanted = new Set(
              (await deps.docker.listManagedNetworks())
                .filter((n) => n.name.startsWith("wanfw_svc_") && n.labels["wanfw.service"] && desiredState.services.has(n.labels["wanfw.service"]))
                .map((n) => n.name),
            );
            for (const networkName of [...wanted].sort()) {
              const connectResult = await connect(deps.docker, PROXY_CONTAINER_NAME, networkName);
              journal(connectResult.step, { networkName }, connectResult);
            }
            const proxy = await deps.docker.findManagedContainerByName(PROXY_CONTAINER_NAME);
            for (const networkName of proxy?.networks ?? []) {
              if (networkName.startsWith("wanfw_svc_") && !wanted.has(networkName)) {
                const result = await disconnect(deps.docker, PROXY_CONTAINER_NAME, networkName);
                journal(result.step, { networkName }, result);
              }
            }
          } catch (err) {
            const message = (err as Error).message;
            journal("error:proxy-container", {}, { error: message });
            return { ok: false, error: { stage: "execute", plugin: "proxy", message } };
          }
        }
      }

      if (planGraph.proxyRender) {
        const rendered = planGraph.proxyRender as { filename?: string; content?: string; reloadCmd?: string[] };
        if (rendered.filename && rendered.content && rendered.reloadCmd) {
          try {
            const result = await applyProxyConfig(
              {
                docker: deps.docker,
                proxycfgDir: deps.proxycfgDir,
                lastApplied: {
                  get: () => {
                    const raw = deps.store.getMeta(LAST_APPLIED_PROXY_CONFIG_KEY);
                    return raw ? (JSON.parse(raw) as AppliedProxyConfig) : undefined;
                  },
                  set: (value) => deps.store.setMeta(LAST_APPLIED_PROXY_CONFIG_KEY, JSON.stringify(value)),
                },
              },
              rendered.filename,
              rendered.content,
              rendered.reloadCmd,
            );
            journal("proxy.reload", { filename: rendered.filename }, { step: "proxy.reload", changed: result.changed, detail: result.detail });
          } catch (err) {
            const message = (err as Error).message;
            journal("proxy.reload", { filename: rendered.filename }, { error: message });
            return { ok: false, error: { stage: "execute", plugin: "proxy", message } };
          }
        }
      }

      ctx.executedPlanId = planId;
      return { ok: true };
    },
  };
}
