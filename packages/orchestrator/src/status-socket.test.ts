import { describe, expect, it, afterEach } from "vitest";
import { request } from "node:http";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { listenOnUnixSocket } from "./uds-server.js";
import { buildStatusSocketRouter, STATUS_SOCKET_ROUTE_ALLOWLIST, type NudgeState } from "./status-socket.js";
import type { HeartbeatState } from "./heartbeat.js";
import { StateStore } from "./state-store/store.js";

function requestOverSocket(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ socketPath, path, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : undefined });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function freshRouter() {
  const heartbeat: HeartbeatState = { current: { phase: "pending-init", ts: "x", version: "0.1.0" } };
  const nudge: NudgeState = { nudgedAt: null, count: 0 };
  const dbDir = await mkdtemp(join(tmpdir(), "wanfw-status-router-"));
  const store = new StateStore(join(dbDir, "state.sqlite3"));
  const stagingDir = await mkdtemp(join(tmpdir(), "wanfw-status-staging-"));
  const bundlesDir = await mkdtemp(join(tmpdir(), "wanfw-status-bundles-"));
  const statusDir = await mkdtemp(join(tmpdir(), "wanfw-status-statusdir-"));
  const secretsDir = await mkdtemp(join(tmpdir(), "wanfw-status-secretsdir-"));
  return {
    router: buildStatusSocketRouter(heartbeat, nudge, { store, stagingDir, statusDir, secretsDir }),
    heartbeat,
    nudge,
    store,
    dbDir,
    stagingDir,
    bundlesDir,
    statusDir,
    secretsDir,
  };
}

describe("status socket route allowlist (invariant #4 enforcement -- keep this green forever)", () => {
  it("registers exactly the allowlisted routes, no more, no fewer", async () => {
    const { router } = await freshRouter();
    const actual = router.listRoutes();
    const expected = [...STATUS_SOCKET_ROUTE_ALLOWLIST];
    expect(actual).toEqual(expect.arrayContaining(expected));
    expect(actual.length).toBe(expected.length);
  });

  it("contains no mutating verbs beyond the explicitly allowed POST /validate, POST /nudge, POST /certs/:name/force-retry and the image-update pair", () => {
    const mutatingLike = STATUS_SOCKET_ROUTE_ALLOWLIST.filter(
      (r) => r.method === "PUT" || r.method === "DELETE" || r.method === "PATCH",
    );
    expect(mutatingLike).toEqual([]);
    // Deliberately stronger than the PUT/DELETE/PATCH filter above: the POST
    // set itself is pinned, so a new POST route cannot slip in silently --
    // adding one requires amending this list on purpose (docs/internal/t6-decisions.md).
    // The image-update pair was added on purpose: "check now", and "install
    // the update the checker already found for the configured image" -- the
    // operator's 2026-11 decision to allow an Update button in the web UI.
    const posts = STATUS_SOCKET_ROUTE_ALLOWLIST.filter((r) => r.method === "POST").map((r) => r.path).sort();
    expect(posts).toEqual(["/certs/:name/force-retry", "/nudge", "/updates/:id/apply", "/updates/:id/check", "/validate"]);
  });
});

describe("status socket handlers (live HTTP over a real Unix socket)", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function boot() {
    const { router, heartbeat, nudge, store, dbDir, stagingDir, bundlesDir, statusDir, secretsDir } = await freshRouter();
    dirs.push(dbDir, stagingDir, bundlesDir, statusDir, secretsDir);
    const dir = await mkdtemp(join(tmpdir(), "wanfw-status-socket-"));
    dirs.push(dir);
    const socketPath = join(dir, "orch-status.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, heartbeat, nudge, store, stagingDir, bundlesDir, statusDir, secretsDir };
  }

  it("GET /status returns the current heartbeat", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "GET", "/status");
    expect(res.status).toBe(200);
    expect((res.body as { phase: string }).phase).toBe("pending-init");
  });

  it("GET /schema returns 404 when no composed schema has been published yet", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "GET", "/schema");
    expect(res.status).toBe(404);
  });

  it("GET /schema returns the published composed schema (T3.2)", async () => {
    const { socketPath, statusDir, store, bundlesDir } = await boot();
    const { publishComposedSchema } = await import("./composed-schema/index.js");
    await publishComposedSchema(store, bundlesDir, statusDir);

    const res = await requestOverSocket(socketPath, "GET", "/schema");
    expect(res.status).toBe(200);
    expect((res.body as { envelope: unknown }).envelope).toBeDefined();
  });

  it("POST /validate validates a draft against the published composed schema", async () => {
    const { socketPath, statusDir, store, bundlesDir } = await boot();
    const { publishComposedSchema } = await import("./composed-schema/index.js");
    await publishComposedSchema(store, bundlesDir, statusDir);

    const res = await requestOverSocket(socketPath, "POST", "/validate", {
      schemaVersion: 1,
      kind: "Service",
      metadata: { id: "jellyfin" },
      spec: {
        deploy: { plugin: "deploy-docker" },
        expose: { hostname: "jellyfin", backendPort: 8096, backendProtocol: "http" },
      },
    });
    expect(res.status).toBe(200);
    expect((res.body as { valid: boolean }).valid).toBe(true);
  });

  it("GET /approvals/pending returns an empty list until T3.7", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "GET", "/approvals/pending");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ pending: [] });
  });

  it("POST /validate returns 503 with no published schema yet, and never mutates heartbeat state (pure function contract, §5.5)", async () => {
    const { socketPath, heartbeat } = await boot();
    const before = JSON.stringify(heartbeat.current);
    const res = await requestOverSocket(socketPath, "POST", "/validate", { schemaVersion: 1 });
    expect(res.status).toBe(503);
    expect(JSON.stringify(heartbeat.current)).toBe(before);
  });

  it("POST /nudge acknowledges and records the nudge (the socket's only allowed side effect)", async () => {
    const { socketPath, nudge } = await boot();
    expect(nudge.count).toBe(0);
    const res = await requestOverSocket(socketPath, "POST", "/nudge");
    expect(res.status).toBe(202);
    expect(nudge.count).toBe(1);
    expect(nudge.nudgedAt).not.toBeNull();
  });

  it("GET /status/services/:id returns 404 when no status doc has been published for that service", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "GET", "/status/services/jellyfin");
    expect(res.status).toBe(404);
  });

  it("GET /status/services/:id returns OBSERVE's published status doc (T3.9)", async () => {
    const { socketPath, statusDir } = await boot();
    await mkdir(join(statusDir, "services"), { recursive: true });
    await writeFile(join(statusDir, "services", "jellyfin.json"), JSON.stringify({ serviceId: "jellyfin", phase: "live", endpoints: [] }));

    const res = await requestOverSocket(socketPath, "GET", "/status/services/jellyfin");
    expect(res.status).toBe(200);
    expect((res.body as { phase: string }).phase).toBe("live");
  });

  it("GET /status/services lists every published status doc (tier1's dashboard read path)", async () => {
    const { socketPath, statusDir } = await boot();
    await mkdir(join(statusDir, "services"), { recursive: true });
    await writeFile(join(statusDir, "services", "jellyfin.json"), JSON.stringify({ serviceId: "jellyfin", phase: "live" }));
    await writeFile(join(statusDir, "services", "kavita.json"), JSON.stringify({ serviceId: "kavita", phase: "reconciling" }));

    const res = await requestOverSocket(socketPath, "GET", "/status/services");
    expect(res.status).toBe(200);
    const services = (res.body as { services: Array<{ serviceId: string }> }).services;
    expect(services.map((s) => s.serviceId).sort()).toEqual(["jellyfin", "kavita"]);
  });

  it("GET /status/plugins returns an empty list before any plugin has reported status", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "GET", "/status/plugins");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ plugins: [] });
  });

  it("GET /status/plugins lists every stored status.report doc (tier1's plugins-page read path)", async () => {
    const { socketPath, statusDir } = await boot();
    await mkdir(join(statusDir, "plugins"), { recursive: true });
    await writeFile(
      join(statusDir, "plugins", "cert-letsencrypt-dns01.json"),
      JSON.stringify({ pluginId: "cert-letsencrypt-dns01", receivedAt: "2026-07-25T00:00:00.000Z", status: { type: "cert-issuer", phase: "working", currentStep: "dns-propagation" } }),
    );
    await writeFile(
      join(statusDir, "plugins", "deploy-docker.json"),
      JSON.stringify({ pluginId: "deploy-docker", receivedAt: "2026-07-25T00:00:00.000Z", status: { type: "deploy", phase: "ok" } }),
    );

    const res = await requestOverSocket(socketPath, "GET", "/status/plugins");
    expect(res.status).toBe(200);
    const plugins = (res.body as { plugins: Array<{ pluginId: string }> }).plugins;
    expect(plugins.map((p) => p.pluginId)).toEqual(["cert-letsencrypt-dns01", "deploy-docker"]);
  });

  it("GET /status/plugins/:id returns 404 for a plugin that never reported, 200 with the doc otherwise", async () => {
    const { socketPath, statusDir } = await boot();
    const missing = await requestOverSocket(socketPath, "GET", "/status/plugins/nope");
    expect(missing.status).toBe(404);

    await mkdir(join(statusDir, "plugins"), { recursive: true });
    await writeFile(
      join(statusDir, "plugins", "cert-letsencrypt-dns01.json"),
      JSON.stringify({ pluginId: "cert-letsencrypt-dns01", receivedAt: "2026-07-25T00:00:00.000Z", status: { type: "cert-issuer", phase: "ok" } }),
    );
    const found = await requestOverSocket(socketPath, "GET", "/status/plugins/cert-letsencrypt-dns01");
    expect(found.status).toBe(200);
    expect((found.body as { status: { phase: string } }).status.phase).toBe("ok");
  });

  it("GET /plugins reflects live trust records (tier1's read path to trust data)", async () => {
    const { socketPath, store } = await boot();
    let res = await requestOverSocket(socketPath, "GET", "/plugins");
    expect(res.body).toEqual({ trusted: [] });

    store.insertTrustRecord({
      plugin_id: "deploy-docker",
      version: "0.1.0",
      sha256: "abc",
      granted_caps_json: "[]",
      sig: "sig",
      created_at: new Date().toISOString(),
    });
    res = await requestOverSocket(socketPath, "GET", "/plugins");
    expect((res.body as { trusted: unknown[] }).trusted).toHaveLength(1);
  });

  it("GET /plugins?pending=true lists staged bundles", async () => {
    const { socketPath, stagingDir } = await boot();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(stagingDir, "b1", "dist"), { recursive: true });
    await writeFile(
      join(stagingDir, "b1", "manifest.json"),
      JSON.stringify({
        manifestVersion: 1,
        id: "b1",
        version: "0.1.0",
        frameworkApi: "^1.0",
        types: ["deploy"],
        entrypoint: "dist/main.js",
        runtime: "node22",
        capabilities: [],
      }),
    );
    const res = await requestOverSocket(socketPath, "GET", "/plugins?pending=true");
    expect((res.body as { staged: unknown[] }).staged).toHaveLength(1);
  });

  it("GET /plugins/:id returns 404 for an untrusted id, 200 with grants for a trusted one", async () => {
    const { socketPath, store } = await boot();
    const missing = await requestOverSocket(socketPath, "GET", "/plugins/nope");
    expect(missing.status).toBe(404);

    store.insertTrustRecord({
      plugin_id: "deploy-docker",
      version: "0.1.0",
      sha256: "abc",
      granted_caps_json: "[]",
      sig: "sig",
      created_at: new Date().toISOString(),
    });
    const found = await requestOverSocket(socketPath, "GET", "/plugins/deploy-docker");
    expect(found.status).toBe(200);
  });

  it("GET /secrets mirrors the admin socket's secret store read-only (names + lastRotated, never values -- T4.1, tier1's read path)", async () => {
    const { socketPath, secretsDir } = await boot();
    await mkdir(join(secretsDir, "cert-letsencrypt-dns01"), { recursive: true, mode: 0o700 });
    await writeFile(join(secretsDir, "cert-letsencrypt-dns01", "acme-account-key"), "the-actual-secret-value", { mode: 0o600 });

    const res = await requestOverSocket(socketPath, "GET", "/secrets");
    expect(res.status).toBe(200);
    const secrets = (res.body as { secrets: Array<{ name: string; lastRotated: string }> }).secrets;
    expect(secrets).toHaveLength(1);
    expect(secrets[0]!.name).toBe("cert-letsencrypt-dns01/acme-account-key");
    expect(JSON.stringify(res.body)).not.toContain("the-actual-secret-value");
  });

  it("POST /certs/:name/force-retry returns 503 when no cert store is wired (freshRouter default)", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "POST", "/certs/wildcard/force-retry");
    expect(res.status).toBe(503);
  });

  describe("POST /certs/:name/force-retry (nudge-class trigger, docs/internal/t6-decisions.md)", () => {
    async function bootWithCerts() {
      const { writeRenewalState } = await import("./certs/store.js");
      const certsDir = await mkdtemp(join(tmpdir(), "wanfw-status-certsdir-"));
      dirs.push(certsDir);
      const dbDir = await mkdtemp(join(tmpdir(), "wanfw-status-forceretry-"));
      dirs.push(dbDir);
      const heartbeat: HeartbeatState = { current: { phase: "pending-init", ts: "x", version: "0.1.0" } };
      const nudge: NudgeState = { nudgedAt: null, count: 0 };
      let retriggered = 0;
      const router = buildStatusSocketRouter(heartbeat, nudge, {
        store: new StateStore(join(dbDir, "state.sqlite3")),
        stagingDir: dbDir,
        certsDir,
        onCertForceRetry: () => {
          retriggered += 1;
        },
      });
      const socketDir = await mkdtemp(join(tmpdir(), "wanfw-status-forceretry-socket-"));
      dirs.push(socketDir);
      const socketPath = join(socketDir, "orch-status.sock");
      servers.push(listenOnUnixSocket(router, socketPath));
      await new Promise((r) => setTimeout(r, 50));
      return { socketPath, certsDir, writeRenewalState, retriggeredCount: () => retriggered };
    }

    it("404s for an unknown cert name and writes nothing", async () => {
      const { socketPath, certsDir } = await bootWithCerts();
      const res = await requestOverSocket(socketPath, "POST", "/certs/junk-name/force-retry");
      expect(res.status).toBe(404);
      const { existsSync } = await import("node:fs");
      expect(existsSync(join(certsDir, "junk-name"))).toBe(false);
    });

    it("202s for the wildcard name even before any cert dir exists (issuance-always-failed case)", async () => {
      const { socketPath, retriggeredCount } = await bootWithCerts();
      const res = await requestOverSocket(socketPath, "POST", "/certs/wildcard/force-retry");
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ acknowledged: true, cert: "wildcard" });
      expect(retriggeredCount()).toBe(1);
    });

    it("clears backoff bookkeeping but keeps lastSuccessAt and lastError, and fires the reconcile trigger", async () => {
      const { socketPath, certsDir, writeRenewalState, retriggeredCount } = await bootWithCerts();
      writeRenewalState(certsDir, "wildcard", {
        consecutiveFailures: 3,
        lastAttemptAt: "2026-07-12T00:00:00.000Z",
        lastSuccessAt: "2026-05-01T00:00:00.000Z",
        lastError: { code: "acme_error", message: "rate limited" },
        nextAttemptAt: "2026-07-12T12:00:00.000Z",
      });

      const res = await requestOverSocket(socketPath, "POST", "/certs/wildcard/force-retry");
      expect(res.status).toBe(202);

      const { readRenewalState } = await import("./certs/store.js");
      expect(readRenewalState(certsDir, "wildcard")).toEqual({
        consecutiveFailures: 0,
        lastSuccessAt: "2026-05-01T00:00:00.000Z",
        lastError: { code: "acme_error", message: "rate limited" },
      });
      expect(retriggeredCount()).toBe(1);
    });
  });

  it("GET /framework mirrors the admin socket's framework doc, null before anything is set (T5.3)", async () => {
    const { socketPath, store } = await boot();
    const before = await requestOverSocket(socketPath, "GET", "/framework");
    expect(before.body).toEqual({ framework: null });

    const doc = {
      schemaVersion: 1,
      kind: "Framework",
      metadata: { id: "framework" },
      spec: { domain: "example.tld", deploymentMode: "subdomain", acmeEmail: "ops@example.tld", roles: {} },
    };
    store.setFrameworkDoc(doc);
    const after = await requestOverSocket(socketPath, "GET", "/framework");
    expect(after.body).toEqual({ framework: doc });
  });

  it("GET /audit returns an empty list when no AuditLog is wired in", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "GET", "/audit");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ entries: [] });
  });

  it("GET /audit mirrors the admin socket's own audit log read-only (entries only, no /audit/verify here)", async () => {
    const { AuditLog } = await import("./audit-log.js");
    const { SigningKeyManager } = await import("./signing-key.js");
    const dbDir = await mkdtemp(join(tmpdir(), "wanfw-status-audit-"));
    dirs.push(dbDir);
    const signingKey = await SigningKeyManager.loadOrCreate(join(dbDir, "signing.key"));
    const auditLog = new AuditLog(join(dbDir, "audit.jsonl"), () => signingKey);
    auditLog.append({ type: "plugin.trust", details: { pluginId: "deploy-docker", version: "0.1.0" } });

    const heartbeat: HeartbeatState = { current: { phase: "pending-init", ts: "x", version: "0.1.0" } };
    const nudge: NudgeState = { nudgedAt: null, count: 0 };
    const router = buildStatusSocketRouter(heartbeat, nudge, {
      store: new StateStore(join(dbDir, "state.sqlite3")),
      stagingDir: dbDir,
      auditLog,
    });
    const socketDir = await mkdtemp(join(tmpdir(), "wanfw-status-audit-socket-"));
    dirs.push(socketDir);
    const socketPath = join(socketDir, "orch-status.sock");
    const server = listenOnUnixSocket(router, socketPath);
    servers.push(server);
    await new Promise((r) => setTimeout(r, 50));

    const res = await requestOverSocket(socketPath, "GET", "/audit");
    expect(res.status).toBe(200);
    const entries = (res.body as { entries: Array<{ type: string }> }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.type).toBe("plugin.trust");
  });

  it("GET /doctor returns an empty checklist when the router has no store wired in", async () => {
    const heartbeat: HeartbeatState = { current: { phase: "pending-init", ts: "x", version: "0.1.0" } };
    const nudge: NudgeState = { nudgedAt: null, count: 0 };
    const router = buildStatusSocketRouter(heartbeat, nudge, undefined);
    const socketDir = await mkdtemp(join(tmpdir(), "wanfw-status-doctor-socket-"));
    dirs.push(socketDir);
    const socketPath = join(socketDir, "orch-status.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));

    const res = await requestOverSocket(socketPath, "GET", "/doctor");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ checks: [] });
  });

  it("GET /doctor mirrors the admin socket's own doctor checks (T5.4)", async () => {
    const { socketPath } = await boot();
    const res = await requestOverSocket(socketPath, "GET", "/doctor");
    expect(res.status).toBe(200);
    const checks = (res.body as { checks: Array<{ name: string; status: string }> }).checks;
    expect(checks.some((c) => c.name === "docker-socket")).toBe(true);
    expect(checks.some((c) => c.name === "framework-doc")).toBe(true);
  });

  describe("GET /containers/:name/{logs,stats} (read-only observability, managed containers only)", () => {
    async function bootWithDocker() {
      const { FakeDockerClient } = await import("./execute/fake-docker-client.js");
      const docker = new FakeDockerClient();
      docker.containers.set("wanfw_kavita", {
        id: "ctr-1",
        name: "wanfw_kavita",
        labels: { "wanfw.managed": "true", "wanfw.service": "kavita" },
        networks: [],
        state: "running",
      });
      docker.addBystanderContainer("some-other-app");
      docker.logsResult = "2026-07-25T00:00:00Z hello from kavita\n";
      docker.statsResult = { cpuPercent: 3.2, memoryBytes: 220_000_000, memoryLimitBytes: 1_000_000_000 };

      const dbDir = await mkdtemp(join(tmpdir(), "wanfw-status-docker-"));
      dirs.push(dbDir);
      const heartbeat: HeartbeatState = { current: { phase: "pending-init", ts: "x", version: "0.1.0" } };
      const nudge: NudgeState = { nudgedAt: null, count: 0 };
      const router = buildStatusSocketRouter(heartbeat, nudge, {
        store: new StateStore(join(dbDir, "state.sqlite3")),
        stagingDir: dbDir,
        docker,
      });
      const socketDir = await mkdtemp(join(tmpdir(), "wanfw-status-docker-socket-"));
      dirs.push(socketDir);
      const socketPath = join(socketDir, "orch-status.sock");
      servers.push(listenOnUnixSocket(router, socketPath));
      await new Promise((r) => setTimeout(r, 50));
      return { socketPath, docker };
    }

    it("returns logs for a managed container, with the tail clamped to 1..1000", async () => {
      const { socketPath, docker } = await bootWithDocker();
      const res = await requestOverSocket(socketPath, "GET", "/containers/wanfw_kavita/logs?tail=99999");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ name: "wanfw_kavita", tail: 1000, logs: "2026-07-25T00:00:00Z hello from kavita\n" });
      expect(docker.logsCalls).toEqual([{ id: "ctr-1", tail: 1000 }]);
    });

    it("defaults the tail to 200 when unspecified or garbage", async () => {
      const { socketPath, docker } = await bootWithDocker();
      await requestOverSocket(socketPath, "GET", "/containers/wanfw_kavita/logs");
      await requestOverSocket(socketPath, "GET", "/containers/wanfw_kavita/logs?tail=banana");
      expect(docker.logsCalls.map((c) => c.tail)).toEqual([200, 200]);
    });

    it("returns a one-shot stats snapshot for a managed container", async () => {
      const { socketPath } = await bootWithDocker();
      const res = await requestOverSocket(socketPath, "GET", "/containers/wanfw_kavita/stats");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        name: "wanfw_kavita",
        state: "running",
        stats: { cpuPercent: 3.2, memoryBytes: 220_000_000, memoryLimitBytes: 1_000_000_000 },
      });
    });

    it("404s for an unmanaged bystander container and for unknown names -- structurally invisible, never queried", async () => {
      const { socketPath, docker } = await bootWithDocker();
      const bystander = await requestOverSocket(socketPath, "GET", "/containers/some-other-app/logs");
      expect(bystander.status).toBe(404);
      const unknown = await requestOverSocket(socketPath, "GET", "/containers/who-dis/stats");
      expect(unknown.status).toBe(404);
      expect(docker.logsCalls).toEqual([]);
      expect(docker.statsCalls).toEqual([]);
    });

    it("503s when no docker client is wired (freshRouter default)", async () => {
      const { socketPath } = await boot();
      const logs = await requestOverSocket(socketPath, "GET", "/containers/wanfw_kavita/logs");
      expect(logs.status).toBe(503);
      const stats = await requestOverSocket(socketPath, "GET", "/containers/wanfw_kavita/stats");
      expect(stats.status).toBe(503);
    });
  });

  it("GET /operator-info mirrors the admin socket's operator info, null before anything is set (T5.5)", async () => {
    const { socketPath, store } = await boot();
    const before = await requestOverSocket(socketPath, "GET", "/operator-info");
    expect(before.body).toEqual({ operatorInfo: null });

    const info = { domain: "example.tld", wanIp: "203.0.113.5", networkProvider: "network-bridge", instructions: ["forward WAN:443 -> LAN IP"] };
    store.setOperatorInfo(info);
    const after = await requestOverSocket(socketPath, "GET", "/operator-info");
    expect(after.body).toEqual({ operatorInfo: info });
  });
});

describe("GET /status/runs", () => {
  it("returns recent runs newest first, each with its journaled steps", async () => {
    const heartbeat: HeartbeatState = { current: { phase: "live", ts: "x", version: "0.1.0" } };
    const nudge: NudgeState = { nudgedAt: null, count: 0 };
    const dbDir = await mkdtemp(join(tmpdir(), "wanfw-status-runs-"));
    const store = new StateStore(join(dbDir, "state.sqlite3"));
    store.appendJournal({ plan_id: "plan-2", step: "ensureContainer:wanfw_kavita", payload_json: "{}", result: JSON.stringify({ changed: true }), ts: "t2" });
    const runs = [
      { phase: "degraded", startedAt: "s2", completedAt: "c2", runCount: 2, triggers: ["nudge"], serviceErrors: [], stageDurationsMs: {}, executedPlanId: "plan-2" },
      { phase: "live", startedAt: "s1", completedAt: "c1", runCount: 1, triggers: ["boot"], serviceErrors: [], stageDurationsMs: {} },
    ] as const;
    let askedFor = 0;
    const router = buildStatusSocketRouter(heartbeat, nudge, {
      store,
      stagingDir: dbDir,
      recentRuns: (limit) => ((askedFor = limit), runs.slice(0, limit) as never),
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-status-runs-sock-"));
    const socketPath = join(dir, "s.sock");
    const server = listenOnUnixSocket(router, socketPath);
    await new Promise((r) => setTimeout(r, 50));
    try {
      const res = await requestOverSocket(socketPath, "GET", "/status/runs?limit=5");
      expect(askedFor).toBe(5);
      const body = res.body as { runs: Array<{ runCount: number; steps: Array<{ step: string; result: unknown }> }> };
      expect(body.runs.map((r) => r.runCount)).toEqual([2, 1]);
      expect(body.runs[0]!.steps).toEqual([{ step: "ensureContainer:wanfw_kavita", ts: "t2", result: { changed: true } }]);
      expect(body.runs[1]!.steps).toEqual([]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
      await rm(dir, { recursive: true, force: true });
      await rm(dbDir, { recursive: true, force: true });
    }
  });
});

describe("status socket: image updates (the web UI's Update / Check buttons)", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function bootWith(updates: Parameters<typeof buildStatusSocketRouter>[2] extends infer E ? (E extends { updates?: infer U } ? U : never) : never) {
    const dir = await mkdtemp(join(tmpdir(), "wanfw-status-updates-"));
    dirs.push(dir);
    const store = new StateStore(join(dir, "state.sqlite3"));
    const router = buildStatusSocketRouter(
      { current: { phase: "live", ts: "x", version: "t" } } as HeartbeatState,
      { nudgedAt: null, count: 0 },
      { store, stagingDir: dir, updates },
    );
    const socketPath = join(dir, "orch-status.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 30));
    return socketPath;
  }

  const snapshot = { generatedAt: "t", timeZone: "UTC", services: [] };

  it("reads the update status, and answers a quick install with its outcome", async () => {
    const calls: string[] = [];
    const socketPath = await bootWith({
      snapshot: () => snapshot,
      check: async (id?: string) => (calls.push(`check ${id}`), []),
      apply: async (id: string, source: string) => (calls.push(`apply ${id} ${source}`), { serviceId: id, result: "up-to-date" as const, detail: "up to date" }),
    });
    expect((await requestOverSocket(socketPath, "GET", "/status/updates")).body).toEqual(snapshot);
    expect((await requestOverSocket(socketPath, "POST", "/updates/web/check")).status).toBe(200);
    const res = await requestOverSocket(socketPath, "POST", "/updates/web/apply");
    expect(res).toMatchObject({ status: 200, body: { result: "up-to-date" } });
    expect(calls).toEqual(["check web", "apply web tier1"]); // always as tier1: only an already-found update
    expect((await requestOverSocket(socketPath, "POST", "/updates/Not_An_Id/apply")).status).toBe(400);
  });

  it("maps refusals to HTTP codes", async () => {
    const { UpdateError } = await import("./updates/job.js");
    const socketPath = await bootWith({
      snapshot: () => snapshot,
      check: async () => {
        throw new UpdateError("no deployed service named nope", "not-found");
      },
      apply: async () => {
        throw new UpdateError("web is still being watched after its last update", "conflict");
      },
    });
    expect((await requestOverSocket(socketPath, "POST", "/updates/nope/check")).status).toBe(404);
    expect(await requestOverSocket(socketPath, "POST", "/updates/web/apply")).toMatchObject({ status: 409, body: { message: expect.stringContaining("watched") } });
  });

  it("a slow install (a big download) answers 202 and carries on in the background", async () => {
    let finish: () => void = () => {};
    const socketPath = await bootWith({
      snapshot: () => snapshot,
      check: async () => [],
      apply: () => new Promise((resolve) => (finish = () => resolve({ serviceId: "web", result: "applied" as const, detail: "x" }))),
    });
    const res = await requestOverSocket(socketPath, "POST", "/updates/web/apply");
    expect(res).toMatchObject({ status: 202, body: { result: "started" } });
    finish();
  }, 10_000);
});
