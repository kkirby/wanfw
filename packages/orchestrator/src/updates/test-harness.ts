import { mkdtemp, rm } from "node:fs/promises";
import type { JsonValue } from "@wanfw/core-schemas";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../state-store/store.js";
import { FakeDockerClient } from "../execute/fake-docker-client.js";
import { buildExecuteStage, type ImageTargetsHolder } from "../reconciler/execute-stage.js";
import type { DesiredState, LoadedDocument } from "../desired-state/index.js";
import type { PlanGraph } from "../reconciler/plan-stage.js";
import type { ReconcileRunContext } from "../reconciler/types.js";
import { UpdateJob, type UpdateJobDeps } from "./job.js";

/**
 * A miniature wanfw for updater tests: a real state store, the fake Docker
 * client, the real EXECUTE stage (so pins really recreate containers) and
 * the real update job, with a hand-cranked clock. `reconcile()` is what
 * the engine would do on `onPinChanged`.
 */
export interface Harness {
  store: StateStore;
  docker: FakeDockerClient;
  job: UpdateJob;
  targets: ImageTargetsHolder;
  services: Map<string, { image: string; updates?: Record<string, unknown> }>;
  clock: { now: Date };
  advance(ms: number): void;
  reconcile(): Promise<void>;
  pinChanges: string[];
  serviceErrors: Map<string, string>;
  cleanup(): Promise<void>;
}

export async function makeHarness(opts: { frameworkUpdates?: Record<string, unknown>; job?: Partial<UpdateJobDeps> } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "wanfw-updates-"));
  const store = new StateStore(join(dir, "state.sqlite3"));
  const docker = new FakeDockerClient();
  const targets: ImageTargetsHolder = { targets: new Map(), serviceIds: new Set(), ready: false };
  const services = new Map<string, { image: string; updates?: Record<string, unknown> }>();
  const clock = { now: new Date(2026, 10, 29, 12, 0, 0) };
  const pinChanges: string[] = [];
  const serviceErrors = new Map<string, string>();
  const execute = buildExecuteStage({ store, docker, proxycfgDir: dir, certsVolumeName: "c", proxycfgVolumeName: "p", imageTargets: targets });

  const reconcile = async (): Promise<void> => {
    const framework: LoadedDocument = {
      kind: "Framework",
      id: "framework",
      spec: { domain: "example.tld", roles: {}, ...(opts.frameworkUpdates ? { updates: opts.frameworkUpdates as JsonValue } : {}) },
      schemaVersion: 1,
      sourcePath: "framework.json",
    };
    const docs = new Map<string, LoadedDocument>();
    const servicePlans: Record<string, unknown> = {};
    for (const [id, svc] of services) {
      docs.set(id, {
        kind: "Service",
        id,
        spec: { deploy: { plugin: "deploy-docker", image: svc.image }, expose: { hostname: `${id}.example.tld`, backendPort: 80 }, ...(svc.updates ? { updates: svc.updates as JsonValue } : {}) },
        schemaVersion: 1,
        sourcePath: `services/${id}.json`,
      });
      servicePlans[id] = { image: svc.image };
    }
    const desiredState: DesiredState = { framework, services: docs, pluginConfigs: new Map(), errors: [] };
    const planGraph = {
      servicePlans,
      routes: [],
      certRequirements: { mode: "per-service", modeChosen: false, certs: [], unissuable: [] },
      routeCerts: [],
    } as unknown as PlanGraph;
    const ctx = { desiredState, planGraph } as unknown as ReconcileRunContext;
    const result = await execute.run(ctx);
    if (!result.ok) throw new Error(`execute failed: ${result.error?.message}`);
  };

  const job = new UpdateJob({
    store,
    docker,
    targets,
    statusDir: dir,
    log: { info: () => {}, warn: () => {}, error: () => {} } as unknown as UpdateJobDeps["log"],
    onPinChanged: (serviceId) => pinChanges.push(serviceId),
    readServiceError: (serviceId) => serviceErrors.get(serviceId),
    now: () => clock.now,
    random: () => 0,
    ...opts.job,
  });

  return {
    store,
    docker,
    job,
    targets,
    services,
    clock,
    advance: (ms) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
    reconcile,
    pinChanges,
    serviceErrors,
    cleanup: async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
