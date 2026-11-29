import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { listenOnUnixSocket, JsonUdsRouter } from "@wanfw/orchestrator";
import { runCli } from "./cli.js";
import { formatCertList } from "./format-certs.js";
import { EXIT_CODES } from "./exit-codes.js";

function captureOutput() {
  const lines: string[] = [];
  const errLines: string[] = [];
  return {
    stdout: (line: string) => lines.push(line),
    stderr: (line: string) => errLines.push(line),
    lines,
    errLines,
  };
}

describe("wanfwctl-inner CLI", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function bootAdminSocket(status: unknown = { phase: "pending-init", ts: "x", version: "0.1.0" }) {
    const router = new JsonUdsRouter();
    router.register("GET", "/status", async () => ({ status: 200, body: status }));
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return socketPath;
  }

  it("status --json: exits 0 and prints the raw status document when the socket is reachable", async () => {
    const socketPath = await bootAdminSocket({ phase: "live", ts: "2026-01-01T00:00:00Z", version: "0.1.0" });
    const out = captureOutput();
    const code = await runCli(["status", "--json"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines.join(""))).toEqual({ phase: "live", ts: "2026-01-01T00:00:00Z", version: "0.1.0" });
  });

  it("status (default): says where the proxy is and exactly what to forward the router to", async () => {
    const socketPath = await bootAdminSocket({
      phase: "live",
      ts: "2026-01-01T00:00:00Z",
      version: "0.1.0",
      lastRunAt: new Date().toISOString(),
      runCount: 7,
      lastTrigger: "timer",
      exposure: {
        provider: "network-macvlan",
        driver: "macvlan",
        parent: "eth0",
        actualIp: "192.168.1.240",
        pinned: true,
        proxyState: "running",
        forwardInstructions: ["WAN:443 -> 192.168.1.240:443", "WAN:80 -> 192.168.1.240:80"],
        problems: [],
      },
    });
    const out = captureOutput();
    const code = await runCli(["status"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    const text = out.lines.join("\n");
    expect(text).toMatch(/Framework: live/);
    expect(text).toMatch(/run #7, triggered by timer/);
    expect(text).toMatch(/proxy address:\s+192\.168\.1\.240 \(pinned\)/);
    expect(text).toMatch(/WAN:443 -> 192\.168\.1\.240:443/);
  });

  it("status: exits 7 (daemonUnreachable) when the admin socket does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-"));
    dirs.push(dir);
    const missingSocket = join(dir, "does-not-exist.sock");
    const out = captureOutput();
    const code = await runCli(["status"], { adminSocketPath: missingSocket, ...out });
    expect(code).toBe(EXIT_CODES.daemonUnreachable);
    expect(out.errLines.join("")).toMatch(/unreachable/);
  });

  it("exits 2 (usage) for an unknown command", async () => {
    const socketPath = await bootAdminSocket();
    const out = captureOutput();
    const code = await runCli(["not-a-real-command"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.usage);
  });

  async function bootKeyRouter() {
    const router = new JsonUdsRouter();
    let publicKeyPem = "PUBKEY-v1";
    router.register("GET", "/key", async () => ({ status: 200, body: { publicKeyPem } }));
    router.register("POST", "/key/rotate", async () => {
      publicKeyPem = "PUBKEY-v2";
      return { status: 200, body: { publicKeyPem } };
    });
    router.register("POST", "/key/import", async ({ body }) => {
      const { privateKeyPem } = body as { privateKeyPem?: string };
      if (!privateKeyPem) return { status: 400, body: { error: "usage" } };
      publicKeyPem = "PUBKEY-IMPORTED";
      return { status: 200, body: { publicKeyPem } };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-key-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return socketPath;
  }

  it("key show: prints the current public key", async () => {
    const socketPath = await bootKeyRouter();
    const out = captureOutput();
    const code = await runCli(["key", "show"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(out.lines.join("")).toBe("PUBKEY-v1");
  });

  it("key rotate: prints the new public key", async () => {
    const socketPath = await bootKeyRouter();
    const out = captureOutput();
    const code = await runCli(["key", "rotate"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(out.lines.join("")).toMatch(/PUBKEY-v2/);
  });

  it("key import: reads PEM from stdin, never argv", async () => {
    const socketPath = await bootKeyRouter();
    const out = captureOutput();
    const code = await runCli(["key", "import"], {
      adminSocketPath: socketPath,
      ...out,
      readStdin: async () => "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n",
    });
    expect(code).toBe(EXIT_CODES.ok);
    expect(out.lines.join("")).toMatch(/PUBKEY-IMPORTED/);
  });

  it("key import: exits usage when stdin is empty", async () => {
    const socketPath = await bootKeyRouter();
    const out = captureOutput();
    const code = await runCli(["key", "import"], {
      adminSocketPath: socketPath,
      ...out,
      readStdin: async () => "",
    });
    expect(code).toBe(EXIT_CODES.usage);
  });

  async function bootAuditRouter(verifyResult: object) {
    const router = new JsonUdsRouter();
    router.register("GET", "/audit", async () => ({
      status: 200,
      body: { entries: [{ seq: 1, type: "log.emit" }] },
    }));
    router.register("POST", "/audit/verify", async () => ({ status: 200, body: verifyResult }));
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-audit-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return socketPath;
  }

  it("audit tail: prints entries as JSON lines", async () => {
    const socketPath = await bootAuditRouter({ valid: true, entryCount: 1 });
    const out = captureOutput();
    const code = await runCli(["audit", "tail"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines[0]!)).toEqual({ seq: 1, type: "log.emit" });
  });

  it("audit tail --verify: exits 0 on a clean chain", async () => {
    const socketPath = await bootAuditRouter({ valid: true, entryCount: 5 });
    const out = captureOutput();
    const code = await runCli(["audit", "tail", "--verify"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(out.lines.join("")).toMatch(/5 entries, chain verified/);
  });

  it("audit tail --verify: exits refused and reports the failure when tampered", async () => {
    const socketPath = await bootAuditRouter({ valid: false, entryCount: 5, failedAtSeq: 3, reason: "hash mismatch" });
    const out = captureOutput();
    const code = await runCli(["audit", "tail", "--verify"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.refused);
    expect(out.errLines.join("")).toMatch(/TAMPER DETECTED at seq 3/);
  });

  let lastTrustBuiltinsBody: unknown;

  async function bootPluginRouter() {
    lastTrustBuiltinsBody = undefined;
    const router = new JsonUdsRouter();
    let trustCalls = 0;
    router.register("GET", "/plugins", async () => ({ status: 200, body: { trusted: [] } }));
    router.register("GET", "/plugins/:id", async ({ params }) =>
      params.id === "deploy-docker"
        ? { status: 200, body: { trusted: [{ plugin_id: "deploy-docker" }], grants: [] } }
        : { status: 404, body: { error: "not_found" } },
    );
    router.register("POST", "/plugins/trust", async ({ body }) => {
      trustCalls++;
      const { id, sha256 } = body as { id: string; sha256: string };
      return { status: 200, body: { pluginId: id, version: "0.1.0", sha256, grantedCaps: ["docker.image.pull"] } };
    });
    router.register("POST", "/plugins/trust-builtins", async ({ body }) => {
      lastTrustBuiltinsBody = body;
      return { status: 200, body: { trusted: [{ pluginId: "deploy-docker" }] } };
    });
    router.register("POST", "/plugins/untrust", async ({ body }) => ({
      status: 200,
      body: { pluginId: (body as { id: string }).id, untrusted: true },
    }));
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-plugin-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, trustCallCount: () => trustCalls };
  }

  it("plugin list: prints trusted plugins", async () => {
    const { socketPath } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "list"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines.join(""))).toEqual({ trusted: [] });
  });

  it("plugin show: prints 404 body and internalError exit for an untrusted id", async () => {
    const { socketPath } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "show", "nope"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.internalError);
  });

  it("plugin trust without --yes does not call the admin socket (dry-run confirmation)", async () => {
    const { socketPath, trustCallCount } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "trust", "deploy-docker@abc123"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.usage); // nothing was trusted -- a script must not read this as success
    expect(trustCallCount()).toBe(0);
    expect(out.lines.join("")).toMatch(/Re-run with --yes/);
  });

  it("plugin trust --yes calls the admin socket and prints granted capabilities", async () => {
    const { socketPath, trustCallCount } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "trust", "deploy-docker@abc123", "--yes"], {
      adminSocketPath: socketPath,
      ...out,
    });
    expect(code).toBe(EXIT_CODES.ok);
    expect(trustCallCount()).toBe(1);
    expect(out.lines.join("")).toMatch(/trusted deploy-docker@abc123/);
  });

  it("plugin trust: usage error when idAtHash is missing the @ separator", async () => {
    const { socketPath } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "trust", "deploy-docker", "--yes"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.usage);
  });

  it("plugin trust --builtin-all requires --yes too", async () => {
    const { socketPath } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "trust", "--builtin-all"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.usage); // not done -> not success
    expect(out.lines.join("")).toMatch(/Re-run with --yes/);
  });

  it("plugin trust --builtin-all --yes trusts every production built-in (no includeTestOnly sent)", async () => {
    const { socketPath } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "trust", "--builtin-all", "--yes"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines.join(""))).toEqual({ trusted: [{ pluginId: "deploy-docker" }] });
    expect(lastTrustBuiltinsBody).toBeUndefined();
  });

  it("plugin trust --builtin-all --include-test-only --yes asks for test-only built-ins too", async () => {
    const { socketPath } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "trust", "--builtin-all", "--include-test-only", "--yes"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(lastTrustBuiltinsBody).toEqual({ includeTestOnly: true });
  });

  it("plugin untrust --yes calls the admin socket", async () => {
    const { socketPath } = await bootPluginRouter();
    const out = captureOutput();
    const code = await runCli(["plugin", "untrust", "deploy-docker", "--yes"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines.join(""))).toEqual({ pluginId: "deploy-docker", untrusted: true });
  });

  async function bootPlanRouter() {
    const router = new JsonUdsRouter();
    let approveCalls: unknown[] = [];
    let revokeCalls: unknown[] = [];
    router.register("GET", "/plans", async () => ({
      status: 200,
      body: { plans: [{ serviceId: "jellyfin", projectionHash: "abc123", approved: false }] },
    }));
    router.register("GET", "/plans/:id", async ({ params }) =>
      params.id === "jellyfin"
        ? { status: 200, body: { serviceId: "jellyfin", projectionHash: "abc123", approved: false, humanRendering: "image: x" } }
        : { status: 404, body: { error: "not_found" } },
    );
    router.register("POST", "/plans/approve", async ({ body }) => {
      approveCalls.push(body);
      return { status: 200, body: { approved: true, serviceId: "jellyfin", projectionHash: "abc123" } };
    });
    router.register("POST", "/plans/revoke", async ({ body }) => {
      revokeCalls.push(body);
      return { status: 200, body: { revoked: true, projectionHash: (body as { projectionHash: string }).projectionHash } };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-plan-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, approveCalls: () => approveCalls, revokeCalls: () => revokeCalls };
  }

  it("plan list: prints gated plans", async () => {
    const { socketPath } = await bootPlanRouter();
    const out = captureOutput();
    const code = await runCli(["plan", "list"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines.join(""))).toEqual({ plans: [{ serviceId: "jellyfin", projectionHash: "abc123", approved: false }] });
  });

  it("plan show: prints one plan's detail", async () => {
    const { socketPath } = await bootPlanRouter();
    const out = captureOutput();
    const code = await runCli(["plan", "show", "jellyfin"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines.join("")).humanRendering).toBe("image: x");
  });

  it("plan approve: requires --service or --hash", async () => {
    const { socketPath, approveCalls } = await bootPlanRouter();
    const out = captureOutput();
    const code = await runCli(["plan", "approve"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.usage);
    expect(approveCalls()).toHaveLength(0);
  });

  it("plan approve --service calls the admin socket with serviceId", async () => {
    const { socketPath, approveCalls } = await bootPlanRouter();
    const out = captureOutput();
    const code = await runCli(["plan", "approve", "--service", "jellyfin"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(approveCalls()).toEqual([{ serviceId: "jellyfin", projectionHash: undefined }]);
  });

  it("plan approve --hash calls the admin socket with projectionHash", async () => {
    const { socketPath, approveCalls } = await bootPlanRouter();
    const out = captureOutput();
    const code = await runCli(["plan", "approve", "--hash", "abc123"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(approveCalls()).toEqual([{ serviceId: undefined, projectionHash: "abc123" }]);
  });

  it("plan revoke calls the admin socket with the projection hash", async () => {
    const { socketPath, revokeCalls } = await bootPlanRouter();
    const out = captureOutput();
    const code = await runCli(["plan", "revoke", "abc123"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(revokeCalls()).toEqual([{ projectionHash: "abc123" }]);
  });

  async function bootSecretRouter() {
    const router = new JsonUdsRouter();
    const setCalls: unknown[] = [];
    const unsetCalls: unknown[] = [];
    router.register("GET", "/secrets", async () => ({
      status: 200,
      body: { secrets: [{ name: "cert-letsencrypt-dns01/acme-account-key", lastRotated: "2026-01-01T00:00:00.000Z" }] },
    }));
    router.register("POST", "/secrets", async ({ body }) => {
      setCalls.push(body);
      return { status: 200, body: { name: (body as { name: string }).name, set: true } };
    });
    router.register("POST", "/secrets/unset", async ({ body }) => {
      unsetCalls.push(body);
      return { status: 200, body: { name: (body as { name: string }).name, unset: true } };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-secret-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, setCalls: () => setCalls, unsetCalls: () => unsetCalls };
  }

  it("secret list: prints names and lastRotated, never a value field", async () => {
    const { socketPath } = await bootSecretRouter();
    const out = captureOutput();
    const code = await runCli(["secret", "list"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    const body = JSON.parse(out.lines.join(""));
    expect(body.secrets).toEqual([{ name: "cert-letsencrypt-dns01/acme-account-key", lastRotated: "2026-01-01T00:00:00.000Z" }]);
  });

  it("secret set: reads the value from stdin, never argv, and forwards it to the admin socket", async () => {
    const { socketPath, setCalls } = await bootSecretRouter();
    const out = captureOutput();
    const code = await runCli(["secret", "set", "cert-letsencrypt-dns01/acme-account-key"], {
      adminSocketPath: socketPath,
      ...out,
      readStdin: async () => "the-secret-value",
    });
    expect(code).toBe(EXIT_CODES.ok);
    expect(setCalls()).toEqual([{ name: "cert-letsencrypt-dns01/acme-account-key", value: "the-secret-value" }]);
  });

  it("secret set: an extra positional argument (a value on argv) is rejected as a usage error, never reaches the admin socket", async () => {
    const { socketPath, setCalls } = await bootSecretRouter();
    const out = captureOutput();
    const code = await runCli(["secret", "set", "ns/name", "value-on-argv"], {
      adminSocketPath: socketPath,
      ...out,
      readStdin: async () => "irrelevant",
    });
    expect(code).toBe(EXIT_CODES.usage);
    expect(setCalls()).toHaveLength(0);
  });

  it("secret set: empty stdin is a usage error", async () => {
    const { socketPath, setCalls } = await bootSecretRouter();
    const out = captureOutput();
    const code = await runCli(["secret", "set", "ns/name"], {
      adminSocketPath: socketPath,
      ...out,
      readStdin: async () => "",
    });
    expect(code).toBe(EXIT_CODES.usage);
    expect(setCalls()).toHaveLength(0);
  });

  it("secret unset: calls the admin socket with the name", async () => {
    const { socketPath, unsetCalls } = await bootSecretRouter();
    const out = captureOutput();
    const code = await runCli(["secret", "unset", "cert-letsencrypt-dns01/acme-account-key"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(unsetCalls()).toEqual([{ name: "cert-letsencrypt-dns01/acme-account-key" }]);
  });

  async function bootCertRouter() {
    const router = new JsonUdsRouter();
    const rollbackCalls: string[] = [];
    router.register("GET", "/certs", async () => ({
      status: 200,
      body: { certs: [{ name: "wildcard", currentGeneration: 2, generations: [1, 2] }] },
    }));
    router.register("POST", "/certs/:name/rollback", async ({ params }) => {
      rollbackCalls.push(params.name!);
      return { status: 200, body: { name: params.name!, rolledBackTo: 1 } };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-cert-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, rollbackCalls: () => rollbackCalls };
  }

  it("cert list --json: prints stored certs and their generations", async () => {
    const { socketPath } = await bootCertRouter();
    const out = captureOutput();
    const code = await runCli(["cert", "list", "--json"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    const body = JSON.parse(out.lines.join(""));
    expect(body.certs).toEqual([{ name: "wildcard", currentGeneration: 2, generations: [1, 2] }]);
  });

  it("cert list (default): a readable table with expiry and renewal status", () => {
    const text = formatCertList({
      certs: [
        { name: "svc-jellyfin", currentGeneration: 1, meta: { names: ["jellyfin.example.tld"], notAfter: "2027-01-01T00:00:00Z" }, renewal: { consecutiveFailures: 0 } },
        { name: "svc-kavita", currentGeneration: 0, renewal: { consecutiveFailures: 2, lastError: { message: "rate limited" }, nextAttemptAt: "2026-07-01T04:00:00Z" } },
        { name: "wildcard", currentGeneration: 3, meta: { names: ["a.example.tld"] }, renewal: { consecutiveFailures: 0, unreferencedSince: "2026-07-01T00:00:00Z" } },
      ],
    });
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^CERT\s+EXPIRES\s+NAMES\s+STATUS$/);
    expect(lines[1]).toMatch(/^svc-jellyfin\s+2027-01-01\s+jellyfin\.example\.tld\s+ok$/);
    expect(lines[2]).toMatch(/FAILING x2: rate limited \(next try 2026-07-01T04:00:00Z\)/);
    expect(lines[3]).toMatch(/unused since 2026-07-01/);
  });

  it("cert rollback: calls the admin socket with the name", async () => {
    const { socketPath, rollbackCalls } = await bootCertRouter();
    const out = captureOutput();
    const code = await runCli(["cert", "rollback", "wildcard"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(rollbackCalls()).toEqual(["wildcard"]);
  });

  async function bootFrameworkRouter() {
    const router = new JsonUdsRouter();
    const setCalls: unknown[] = [];
    router.register("GET", "/framework", async () => ({ status: 200, body: { framework: null } }));
    router.register("POST", "/framework", async ({ body }) => {
      setCalls.push(body);
      return { status: 200, body: { set: true } };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-framework-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, setCalls: () => setCalls };
  }

  it("framework show: prints the admin socket's response", async () => {
    const { socketPath } = await bootFrameworkRouter();
    const out = captureOutput();
    const code = await runCli(["framework", "show"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(out.lines.join(""))).toEqual({ framework: null });
  });

  it("framework set: reads JSON from stdin and forwards it to the admin socket", async () => {
    const { socketPath, setCalls } = await bootFrameworkRouter();
    const out = captureOutput();
    const doc = { schemaVersion: 1, kind: "Framework", metadata: { id: "framework" }, spec: { domain: "example.tld" } };
    const code = await runCli(["framework", "set"], {
      adminSocketPath: socketPath,
      ...out,
      readStdin: async () => JSON.stringify(doc),
    });
    expect(code).toBe(EXIT_CODES.ok);
    expect(setCalls()).toEqual([doc]);
  });

  it("framework set: invalid JSON on stdin is a usage error, never reaches the admin socket", async () => {
    const { socketPath, setCalls } = await bootFrameworkRouter();
    const out = captureOutput();
    const code = await runCli(["framework", "set"], { adminSocketPath: socketPath, ...out, readStdin: async () => "not json" });
    expect(code).toBe(EXIT_CODES.usage);
    expect(setCalls()).toHaveLength(0);
  });

  it("config set strictApprovals: merges the value into the existing framework doc's spec and forwards it (T6.2)", async () => {
    const { socketPath, setCalls } = await bootFrameworkRouterWithDoc({
      schemaVersion: 1,
      kind: "Framework",
      metadata: { id: "framework" },
      spec: { domain: "example.tld", strictApprovals: "powerful" },
    });
    const out = captureOutput();
    const code = await runCli(["config", "set", "strictApprovals", "all"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(setCalls()).toEqual([
      { schemaVersion: 1, kind: "Framework", metadata: { id: "framework" }, spec: { domain: "example.tld", strictApprovals: "all" } },
    ]);
    expect(out.lines.some((l) => l.includes("strictApprovals set to 'all'"))).toBe(true);
  });

  it("config set strictApprovals: rejects an invalid value without calling the admin socket", async () => {
    const { socketPath, setCalls } = await bootFrameworkRouter();
    const out = captureOutput();
    const code = await runCli(["config", "set", "strictApprovals", "bogus"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.usage);
    expect(setCalls()).toHaveLength(0);
  });

  it("config set strictApprovals: errors when there is no framework doc yet", async () => {
    const { socketPath } = await bootFrameworkRouter();
    const out = captureOutput();
    const code = await runCli(["config", "set", "strictApprovals", "all"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.usage);
    expect(out.errLines.some((l) => l.includes("no framework document"))).toBe(true);
  });

  async function bootFrameworkRouterWithDoc(doc: unknown) {
    const router = new JsonUdsRouter();
    const setCalls: unknown[] = [];
    router.register("GET", "/framework", async () => ({ status: 200, body: { framework: doc } }));
    router.register("POST", "/framework", async ({ body }) => {
      setCalls.push(body);
      return { status: 200, body: { set: true } };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-framework-doc-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, setCalls: () => setCalls };
  }

  async function bootBannerPlanRouter(plan: unknown) {
    const router = new JsonUdsRouter();
    const approveCalls: unknown[] = [];
    router.register("GET", "/plans/:id", async () => ({ status: 200, body: plan }));
    router.register("POST", "/plans/approve", async ({ body }) => {
      approveCalls.push(body);
      return { status: 200, body: { approved: true, serviceId: (plan as { serviceId: string }).serviceId, projectionHash: (plan as { projectionHash: string }).projectionHash } };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-plan-banner-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, approveCalls: () => approveCalls };
  }

  it("plan show: prints catastrophic-grant banners before the JSON body (T6.1)", async () => {
    const plan = {
      serviceId: "evil",
      tier: "powerful",
      projectionHash: "h",
      humanRendering: "x",
      approved: false,
      banners: ["**This grant is equivalent to root on the host**: bind-mounts the Docker socket"],
    };
    const { socketPath } = await bootBannerPlanRouter(plan);
    const out = captureOutput();
    const code = await runCli(["plan", "show", "evil"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(out.lines.some((l) => l.includes("equivalent to root on the host"))).toBe(true);
  });

  it("plan approve --service: prints the self-exposure banner before approving (T6.1/ADR-7)", async () => {
    const plan = {
      serviceId: "tier1",
      tier: "powerful",
      projectionHash: "h",
      humanRendering: "x",
      approved: false,
      banners: ["**You are exposing the control plane of this system to the WAN, behind password auth only** (ADR-7)"],
    };
    const { socketPath, approveCalls } = await bootBannerPlanRouter(plan);
    const out = captureOutput();
    const code = await runCli(["plan", "approve", "--service", "tier1"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(out.lines.some((l) => l.includes("exposing the control plane"))).toBe(true);
    expect(approveCalls()).toEqual([{ serviceId: "tier1", projectionHash: undefined }]);
  });

  async function bootDoctorRouter(checks: Array<{ name: string; status: string; message: string }>) {
    const router = new JsonUdsRouter();
    router.register("GET", "/doctor", async () => ({ status: 200, body: { checks } }));
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-doctor-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath };
  }

  it("doctor: prints every check with its status symbol, exits ok when nothing failed", async () => {
    const { socketPath } = await bootDoctorRouter([
      { name: "docker-socket", status: "pass", message: "Docker socket reachable" },
      { name: "dns-provider", status: "info", message: "dnsProvider bound to 'dns-namecheap'" },
    ]);
    const out = captureOutput();
    const code = await runCli(["doctor"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(out.lines.some((l) => l.includes("[pass] docker-socket"))).toBe(true);
    expect(out.lines.some((l) => l.includes("[info] dns-provider"))).toBe(true);
  });

  it("doctor: exits with validationFailure when any check failed", async () => {
    const { socketPath } = await bootDoctorRouter([
      { name: "docker-socket", status: "pass", message: "ok" },
      { name: "proxy-container", status: "fail", message: "wanfw-proxy is not running" },
    ]);
    const out = captureOutput();
    const code = await runCli(["doctor"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.validationFailure);
    expect(out.lines.some((l) => l.includes("[FAIL] proxy-container"))).toBe(true);
  });

  async function bootUninstallRouter(opts: { unavailable?: boolean; empty?: boolean } = {}) {
    const calls: Array<{ removeVolumes?: boolean; dryRun?: boolean }> = [];
    const router = new JsonUdsRouter();
    router.register("POST", "/uninstall", async ({ body }) => {
      if (opts.unavailable) {
        return { status: 501, body: { error: "docker_unavailable", message: "no Docker client configured" } };
      }
      const { removeVolumes, dryRun } = (body ?? {}) as { removeVolumes?: boolean; dryRun?: boolean };
      calls.push({ removeVolumes, dryRun });
      if (opts.empty) {
        return { status: 200, body: { containers: [], networks: [], volumes: [] } };
      }
      return {
        status: 200,
        body: {
          containers: ["wanfw-proxy"],
          networks: ["wanfw_exposure", "wanfw_svc_kavita"],
          volumes: removeVolumes ? ["wanfw_kavita_config"] : [],
        },
      };
    });
    const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-uninstall-"));
    dirs.push(dir);
    const socketPath = join(dir, "admin.sock");
    servers.push(listenOnUnixSocket(router, socketPath));
    await new Promise((r) => setTimeout(r, 50));
    return { socketPath, calls };
  }

  it("uninstall: previews the plan, prompts, and on 'y' performs the real removal", async () => {
    const { socketPath, calls } = await bootUninstallRouter();
    const out = captureOutput();
    const code = await runCli(["uninstall"], {
      adminSocketPath: socketPath,
      ...out,
      prompt: async () => "y",
    });
    expect(code).toBe(EXIT_CODES.ok);
    expect(calls).toEqual([
      { removeVolumes: undefined, dryRun: true },
      { removeVolumes: undefined, dryRun: false },
    ]);
    expect(out.lines.some((l) => l.includes("container: wanfw-proxy"))).toBe(true);
    expect(out.lines.some((l) => l.includes("network:   wanfw_exposure"))).toBe(true);
    expect(out.lines.some((l) => l.includes("removed 1 container(s), 2 network(s), 0 volume(s)"))).toBe(true);
    expect(out.lines.some((l) => l.includes("docker compose down"))).toBe(true);
  });

  it("uninstall: aborts without calling the real removal when the operator declines", async () => {
    const { socketPath, calls } = await bootUninstallRouter();
    const out = captureOutput();
    const code = await runCli(["uninstall"], {
      adminSocketPath: socketPath,
      ...out,
      prompt: async () => "n",
    });
    expect(code).toBe(EXIT_CODES.ok);
    expect(calls).toEqual([{ removeVolumes: undefined, dryRun: true }]);
    expect(out.lines.some((l) => l.includes("aborted"))).toBe(true);
  });

  it("uninstall --yes: skips the prompt entirely", async () => {
    const { socketPath, calls } = await bootUninstallRouter();
    const out = captureOutput();
    const code = await runCli(["uninstall", "--yes"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(calls).toEqual([
      { removeVolumes: undefined, dryRun: true },
      { removeVolumes: undefined, dryRun: false },
    ]);
  });

  it("uninstall --remove-volumes: includes volumes in the plan and the real request", async () => {
    const { socketPath, calls } = await bootUninstallRouter();
    const out = captureOutput();
    const code = await runCli(["uninstall", "--remove-volumes", "--yes"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(calls).toEqual([
      { removeVolumes: true, dryRun: true },
      { removeVolumes: true, dryRun: false },
    ]);
    expect(out.lines.some((l) => l.includes("volume:    wanfw_kavita_config (DATA WILL BE DESTROYED)"))).toBe(true);
  });

  it("uninstall: exits internalError with a clear message when no Docker client is configured", async () => {
    const { socketPath } = await bootUninstallRouter({ unavailable: true });
    const out = captureOutput();
    const code = await runCli(["uninstall", "--yes"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.internalError);
    expect(out.errLines.join("")).toMatch(/no Docker client is configured/);
  });

  it("uninstall: still reminds the operator to run `docker compose down` when there's nothing wanfw-managed to remove", async () => {
    const { socketPath, calls } = await bootUninstallRouter({ empty: true });
    const out = captureOutput();
    const code = await runCli(["uninstall"], { adminSocketPath: socketPath, ...out });
    expect(code).toBe(EXIT_CODES.ok);
    expect(calls).toEqual([{ removeVolumes: undefined, dryRun: true }]);
    expect(out.lines.some((l) => l.includes("nothing to remove"))).toBe(true);
    expect(out.lines.some((l) => l.includes("docker compose down"))).toBe(true);
  });

  it("status: in bridge mode, never presents the proxy's Docker-internal address as something to forward to", async () => {
    const socketPath = await bootAdminSocket({
      phase: "live",
      ts: "x",
      version: "0.1.0",
      exposure: { provider: "network-bridge", driver: "bridge", actualIp: "172.20.0.2", pinned: false, hostPorts: [443, 80], proxyState: "running", forwardInstructions: ["WAN:443 -> 192.168.1.10:443"], problems: [] },
    });
    const out = captureOutput();
    await runCli(["status"], { adminSocketPath: socketPath, ...out });
    const text = out.lines.join("\n");
    expect(text).not.toMatch(/172\.20\.0\.2/);
    expect(text).toMatch(/published on this host's ports: 443, 80/);
  });

  describe("approve", () => {
    async function bootPlans(plans: unknown[]) {
      const router = new JsonUdsRouter();
      const approvals: unknown[] = [];
      router.register("GET", "/plans", async () => ({ status: 200, body: { plans } }));
      router.register("POST", "/plans/approve", async ({ body }) => {
        approvals.push(body);
        return { status: 200, body: { approved: true } };
      });
      const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-approve-"));
      dirs.push(dir);
      const socketPath = join(dir, "admin.sock");
      servers.push(listenOnUnixSocket(router, socketPath));
      await new Promise((r) => setTimeout(r, 30));
      return { socketPath, approvals };
    }
    const kavita = { serviceId: "kavita", projectionHash: "h-kavita", humanRendering: "bind mount /srv/books read-only at /books", approved: false, banners: [] };
    const root = { serviceId: "agent", projectionHash: "h-agent", humanRendering: "bind mount /var/run/docker.sock", approved: false, banners: ["This grant is equivalent to root on the host"] };

    it("shows what the only waiting service asks for, asks to confirm, and approves exactly that plan hash", async () => {
      const { socketPath, approvals } = await bootPlans([kavita]);
      const out = captureOutput();
      const asked: string[] = [];
      const code = await runCli(["approve"], { adminSocketPath: socketPath, ...out, prompt: async (q) => (asked.push(q), "y") });
      expect(code).toBe(EXIT_CODES.ok);
      expect(out.lines.join("\n")).toMatch(/It asks for:\s+bind mount \/srv\/books read-only at \/books/);
      expect(asked).toEqual(["Approve exactly this for kavita? [y/N] "]);
      expect(approvals).toEqual([{ projectionHash: "h-kavita" }]);
    });

    it("prints the root-equivalent banner before asking, and approves nothing unless told yes", async () => {
      const { socketPath, approvals } = await bootPlans([root]);
      const out = captureOutput();
      await runCli(["approve", "agent"], { adminSocketPath: socketPath, ...out, prompt: async () => "" });
      expect(out.lines.join("\n")).toMatch(/equivalent to root on the host/);
      expect(out.lines.join("\n")).toMatch(/Nothing approved/);
      expect(approvals).toEqual([]);
    });

    it("asks which one when several are waiting; --yes requires naming one", async () => {
      const { socketPath, approvals } = await bootPlans([kavita, root]);
      const out = captureOutput();
      await runCli(["approve"], { adminSocketPath: socketPath, ...out, prompt: async (q) => (q.startsWith("Which") ? "1" : "y") });
      expect(approvals).toEqual([{ projectionHash: "h-kavita" }]);

      const out2 = captureOutput();
      const code = await runCli(["approve", "--yes"], { adminSocketPath: socketPath, ...out2 });
      expect(code).toBe(EXIT_CODES.usage);
    });

    it("says so when nothing is waiting, or the named service isn't", async () => {
      const { socketPath } = await bootPlans([kavita]);
      const out = captureOutput();
      expect(await runCli(["approve", "plex"], { adminSocketPath: socketPath, ...out })).toBe(EXIT_CODES.usage);
      const empty = await bootPlans([]);
      const out2 = captureOutput();
      await runCli(["approve"], { adminSocketPath: empty.socketPath, ...out2 });
      expect(out2.lines.join("")).toMatch(/Nothing is waiting/);
    });
  });

  describe("services / service show / logs / reconcile", () => {
    async function boot() {
      const router = new JsonUdsRouter();
      const calls: string[] = [];
      const kavita = {
        serviceId: "kavita",
        phase: "error",
        endpoints: ["kavita.example.tld"],
        containerName: "wanfw_kavita",
        container: { name: "wanfw_kavita", state: "exited", restartCount: 0, exitCode: 1, image: "jvmilazz0/kavita:latest" },
        cert: { source: "preferred", name: "svc-kavita", notAfter: "2027-01-01T00:00:00Z" },
        lastError: { stage: "container", message: "container exited with code 1" },
      };
      router.register("GET", "/services", async () => ({ status: 200, body: { services: [kavita] } }));
      router.register("GET", "/services/:id", async ({ params }) => (params.id === "kavita" ? { status: 200, body: kavita } : { status: 404, body: { error: "not_found", message: "nope" } }));
      router.register("GET", "/containers/:name/logs", async ({ params, req }) => (calls.push(`${params.name} ${req.url}`), { status: 200, body: { logs: "line 1\nline 2" } }));
      router.register("POST", "/reconcile", async () => (calls.push("reconcile"), { status: 200, body: { requested: true } }));
      const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-svc-"));
      dirs.push(dir);
      const socketPath = join(dir, "admin.sock");
      servers.push(listenOnUnixSocket(router, socketPath));
      await new Promise((r) => setTimeout(r, 30));
      return { socketPath, calls };
    }

    it("services: a table with what's wrong", async () => {
      const { socketPath } = await boot();
      const out = captureOutput();
      await runCli(["services"], { adminSocketPath: socketPath, ...out });
      const lines = out.lines.join("\n").split("\n");
      expect(lines[0]).toMatch(/^SERVICE\s+PHASE\s+HOSTNAME\s+CONTAINER\s+CERT\s+PROBLEM$/);
      expect(lines[1]).toMatch(/^kavita\s+error\s+kavita\.example\.tld\s+exited\s+svc-kavita\s+container exited with code 1$/);
    });

    it("service show: details, including the exit code and the logs command", async () => {
      const { socketPath } = await boot();
      const out = captureOutput();
      expect(await runCli(["service", "show", "kavita"], { adminSocketPath: socketPath, ...out })).toBe(EXIT_CODES.ok);
      const text = out.lines.join("\n");
      expect(text).toMatch(/container:\s+wanfw_kavita \(exited, exit 1\)/);
      expect(text).toMatch(/wanfwctl logs kavita/);
    });

    it("logs: fetches the service container's logs (and `logs proxy` the proxy's)", async () => {
      const { socketPath, calls } = await boot();
      const out = captureOutput();
      await runCli(["logs", "kavita", "--tail", "50"], { adminSocketPath: socketPath, ...out });
      await runCli(["logs", "proxy"], { adminSocketPath: socketPath, ...captureOutput() });
      expect(out.lines.join("\n")).toBe("line 1\nline 2");
      expect(calls).toEqual(["wanfw_kavita /containers/wanfw_kavita/logs?tail=50", "wanfw-proxy /containers/wanfw-proxy/logs?tail=200"]);
    });

    it("reconcile: asks the orchestrator to reconcile now", async () => {
      const { socketPath, calls } = await boot();
      await runCli(["reconcile"], { adminSocketPath: socketPath, ...captureOutput() });
      expect(calls).toEqual(["reconcile"]);
    });
  });

  describe("image updates", () => {
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const snapshot = {
      generatedAt: iso(0),
      timeZone: "America/Chicago",
      services: [
        {
          serviceId: "jellyfin",
          ref: "linuxserver/jellyfin:latest",
          policy: { mode: "auto", check: "daily", window: "03:00-05:00" },
          summary: "waiting-for-window",
          running: { imageId: "sha256:aaaaaaaaaaaa1111", digest: "linuxserver/jellyfin@sha256:d1", since: iso(86_400_000), source: "adopted" },
          localOnly: false,
          lastCheckedAt: iso(2 * 3600_000),
          available: { digest: "sha256:d2", since: iso(2 * 3600_000), waitingForWindow: true },
        },
        {
          serviceId: "kavita",
          ref: "linuxserver/kavita",
          policy: { mode: "notify", check: "daily" },
          summary: "update-available",
          localOnly: false,
          lastCheckedAt: iso(3600_000),
          available: { digest: "sha256:k2", since: iso(3600_000) },
          lastResult: { kind: "rolled-back", at: iso(3 * 3600_000), detail: "the new version keeps restarting" },
        },
        { serviceId: "puppy", ref: "puppy-points:latest", policy: { mode: "off", check: "daily" }, summary: "off", localOnly: true },
      ],
    };

    async function boot() {
      const calls: Array<{ method: string; path: string; body?: unknown }> = [];
      const router = new JsonUdsRouter();
      router.register("GET", "/updates", async () => ({ status: 200, body: snapshot }));
      router.register("POST", "/updates/check", async ({ body }) => (calls.push({ method: "POST", path: "/updates/check", body }), { status: 200, body: { services: [snapshot.services[1]] } }));
      router.register("POST", "/updates/:id/apply", async ({ params }) => {
        calls.push({ method: "POST", path: `/updates/${params.id}/apply` });
        if (params.id === "busy") return { status: 409, body: { error: "conflict", message: "busy is still being watched after its last update; try again in a few minutes" } };
        if (params.id === "puppy") return { status: 200, body: { serviceId: "puppy", result: "up-to-date", detail: "puppy-points:latest is up to date" } };
        return { status: 200, body: { serviceId: params.id, result: "applied", from: "sha256:aaaaaaaaaaaa1111", to: "sha256:bbbbbbbbbbbb2222", detail: "x" } };
      });
      router.register("POST", "/updates/:id/rollback", async ({ params }) => (calls.push({ method: "POST", path: `/updates/${params.id}/rollback` }), { status: 200, body: { serviceId: params.id, from: "b", to: "a", detail: "kavita: back to aaaa" } }));
      router.register("GET", "/services/:id", async () => ({ status: 200, body: { serviceId: "jellyfin", phase: "live", container: { name: "wanfw_jellyfin", state: "running", restartCount: 0, image: "linuxserver/jellyfin@sha256:d1" } } }));
      const dir = await mkdtemp(join(tmpdir(), "wanfw-cli-upd-"));
      dirs.push(dir);
      const socketPath = join(dir, "admin.sock");
      servers.push(listenOnUnixSocket(router, socketPath));
      await new Promise((r) => setTimeout(r, 30));
      return { socketPath, calls };
    }

    it("updates: a table of every service's setting and state, with what to do next", async () => {
      const { socketPath } = await boot();
      const out = captureOutput();
      expect(await runCli(["updates"], { adminSocketPath: socketPath, ...out })).toBe(EXIT_CODES.ok);
      const text = out.lines.join("\n");
      const lines = text.split("\n");
      expect(lines[0]).toMatch(/^SERVICE\s+IMAGE\s+MODE\s+CHECK\s+CHECKED\s+STATUS$/);
      expect(lines[1]).toMatch(/^jellyfin\s+linuxserver\/jellyfin:latest\s+auto 03:00-05:00\s+daily\s+2h ago\s+update waiting for 03:00-05:00$/);
      expect(lines[2]).toMatch(/^kavita\s+linuxserver\/kavita\s+notify\s+daily\s+60m ago\s+update available \(60m ago\)$/);
      expect(lines[3]).toMatch(/^puppy\s+puppy-points:latest\s+off\s+-\s+never\s+off$/);
      expect(text).toContain("kavita: rolled back 3h ago: the new version keeps restarting");
      expect(text).toContain("Install with: wanfwctl update kavita");
      expect(text).toContain("Install windows are in America/Chicago time.");
    });

    it("update <service>: installs and says how it's watched; already up to date says so", async () => {
      const { socketPath, calls } = await boot();
      const out = captureOutput();
      expect(await runCli(["update", "kavita"], { adminSocketPath: socketPath, ...out })).toBe(EXIT_CODES.ok);
      expect(out.lines.join("\n")).toContain("Updating kavita: aaaaaaaaaaaa -> bbbbbbbbbbbb.");
      expect(out.lines.join("\n")).toContain("rolled back automatically");
      const up = captureOutput();
      await runCli(["update", "puppy"], { adminSocketPath: socketPath, ...up });
      expect(up.lines.join("\n")).toContain("Already up to date: puppy-points:latest is up to date.");
      expect(calls.map((c) => c.path)).toEqual(["/updates/kavita/apply", "/updates/puppy/apply"]);
    });

    it("update: a refusal is shown in plain words with a non-zero exit", async () => {
      const { socketPath } = await boot();
      const out = captureOutput();
      expect(await runCli(["update", "busy"], { adminSocketPath: socketPath, ...out })).toBe(EXIT_CODES.refused);
      expect(out.errLines).toEqual(["error: busy is still being watched after its last update; try again in a few minutes"]);
    });

    it("update check [service] and update rollback <service>", async () => {
      const { socketPath, calls } = await boot();
      await runCli(["update", "check"], { adminSocketPath: socketPath, ...captureOutput() });
      await runCli(["update", "check", "kavita"], { adminSocketPath: socketPath, ...captureOutput() });
      const rb = captureOutput();
      await runCli(["update", "rollback", "kavita"], { adminSocketPath: socketPath, ...rb });
      expect(calls).toEqual([
        { method: "POST", path: "/updates/check", body: {} },
        { method: "POST", path: "/updates/check", body: { serviceId: "kavita" } },
        { method: "POST", path: "/updates/kavita/rollback" },
      ]);
      expect(rb.lines.join("\n")).toContain("Rolled back. kavita: back to aaaa");
      const bad = captureOutput();
      expect(await runCli(["update", "rollback"], { adminSocketPath: socketPath, ...bad })).toBe(EXIT_CODES.usage);
    });

    it("service show: includes the service's update setting and state", async () => {
      const { socketPath } = await boot();
      const out = captureOutput();
      await runCli(["service", "show", "jellyfin"], { adminSocketPath: socketPath, ...out });
      const text = out.lines.join("\n");
      expect(text).toMatch(/updates:\s+auto, checked daily \(installs 03:00-05:00 America\/Chicago\) -- update waiting for 03:00-05:00/);
      expect(text).toMatch(/running:\s+aaaaaaaaaaaa since/);
    });

    it("config set updates.*: framework-wide defaults, merged into the framework doc", async () => {
      const { socketPath, setCalls } = await bootFrameworkRouterWithDoc({
        schemaVersion: 1,
        kind: "Framework",
        metadata: { id: "framework" },
        spec: { domain: "example.tld", updates: { check: "weekly" } },
      });
      const out = captureOutput();
      expect(await runCli(["config", "set", "updates.mode", "auto"], { adminSocketPath: socketPath, ...out })).toBe(EXIT_CODES.ok);
      expect((setCalls()[0] as { spec: unknown }).spec).toEqual({ domain: "example.tld", updates: { check: "weekly", mode: "auto" } });
      expect(out.lines.join("\n")).toContain("waiting for approval");
      await runCli(["config", "set", "updates.window", "03:00-05:00"], { adminSocketPath: socketPath, ...captureOutput() });
      expect((setCalls()[1] as { spec: { updates: unknown } }).spec.updates).toEqual({ check: "weekly", window: "03:00-05:00" });
      const bad = captureOutput();
      expect(await runCli(["config", "set", "updates.window", "3am"], { adminSocketPath: socketPath, ...bad })).toBe(EXIT_CODES.usage);
      expect(await runCli(["config", "set", "updates.check", "monthly"], { adminSocketPath: socketPath, ...captureOutput() })).toBe(EXIT_CODES.usage);
    });
  });
});

