import { Command } from "commander";
import { adminRequest, AdminSocketUnreachableError } from "./admin-client.js";
import { EXIT_CODES } from "./exit-codes.js";
import { hostNetworkFromEnv, runInit } from "./init.js";
import { formatStatus, type StatusBody } from "./format-status.js";
import { formatCertList, type CertListBody } from "./format-certs.js";
import { formatService, formatServices, type ServiceStatus } from "./format-services.js";
import { formatServiceUpdate, formatUpdates, shortId, type ServiceUpdateStatus, type UpdatesBody } from "./format-updates.js";

/** An image download can take minutes (a 1 GB Jellyfin image on a slow link). */
const UPDATE_TIMEOUT_MS = 20 * 60_000;

export interface CliDeps {
  adminSocketPath: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  readStdin?: () => Promise<string>;
  /** Prompts the operator interactively; defaults to a real readline over stdin/stdout (no TTY over `docker exec -i`, so answers are never masked). Injectable for tests. */
  prompt?: (question: string) => Promise<string>;
}

// Feeds prompt() calls from stdin incrementally, not by reading to EOF
// first. `docker exec -i` (the only way `wanfwctl` ever runs) never
// provides a real TTY, and Node's readline has a well-documented gotcha
// over piped input: 'line' events fire as soon as data arrives regardless
// of whether a `.question()` call is actively awaiting one, so lines that
// arrive before the next `.question()` call can be delivered to the wrong
// call or dropped entirely. A single persistent 'data' listener that
// splits on newlines and either resolves a pending question or queues the
// line for the next one sidesteps that race without needing to buffer
// the *entire* input first: an operator piping a small answers file gets
// every line delivered in order the instant it's available, and an
// operator typing answers live at a real terminal (no piped file at all)
// gets each question printed immediately rather than the process
// appearing to hang until they send EOF (Ctrl-D) -- the bug this eager-
// read version had, since it printed nothing until the entire stream
// closed.
let stdinLineListenerAttached = false;
let stdinLineBuffer = "";
const queuedStdinLines: string[] = [];
const pendingStdinLineResolvers: Array<(line: string) => void> = [];

function ensureStdinLineListener(): void {
  if (stdinLineListenerAttached) return;
  stdinLineListenerAttached = true;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    if (process.stdin.isTTY && process.stdin.isRaw) {
      // Raw mode (secret entry, echo off): handle editing keys ourselves.
      for (const ch of chunk) {
        if (ch === "\u0003") process.exit(130); // Ctrl-C
        else if (ch === "\u007f" || ch === "\b") stdinLineBuffer = stdinLineBuffer.slice(0, -1);
        else if (ch === "\r" || ch === "\n") stdinLineBuffer += "\n";
        else stdinLineBuffer += ch;
      }
    } else {
      stdinLineBuffer += chunk;
    }
    let idx: number;
    while ((idx = stdinLineBuffer.indexOf("\n")) !== -1) {
      const line = stdinLineBuffer.slice(0, idx).replace(/\r$/, "");
      stdinLineBuffer = stdinLineBuffer.slice(idx + 1);
      const resolver = pendingStdinLineResolvers.shift();
      if (resolver) resolver(line);
      else queuedStdinLines.push(line);
    }
  });
}

function nextStdinLine(): Promise<string> {
  ensureStdinLineListener();
  const queued = queuedStdinLines.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  return new Promise<string>((resolve) => pendingStdinLineResolvers.push(resolve));
}

async function defaultPrompt(question: string): Promise<string> {
  process.stdout.write(question);
  const line = await nextStdinLine();
  // Over piped input (`docker exec -i` with no TTY) nothing echoes the
  // answer, so show it; a real terminal already did.
  if (!process.stdin.isTTY) process.stdout.write(`${line}\n`);
  return line;
}

/** Like defaultPrompt, but the answer is never shown: typed with echo off on a real terminal, printed as "(hidden)" when piped (API keys, passwords). */
async function secretPrompt(question: string): Promise<string> {
  process.stdout.write(question);
  if (!process.stdin.isTTY) {
    // Piped answers: acknowledge the line without printing the secret itself.
    const line = await nextStdinLine();
    process.stdout.write(line ? "(hidden)\n" : "\n");
    return line;
  }
  ensureStdinLineListener();
  process.stdin.setRawMode(true);
  try {
    return await nextStdinLine();
  } finally {
    process.stdin.setRawMode(false);
    process.stdout.write("\n");
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** T6.1: prints any catastrophic-grant/self-exposure banners on a gated-plan body unmissably, before the rest of the output. */
interface PendingPlan {
  serviceId: string;
  projectionHash: string;
  humanRendering: string;
  approved: boolean;
  banners?: string[];
  stale?: boolean;
}

function printBanners(deps: CliDeps, body: unknown): void {
  const banners = (body as { banners?: string[] } | undefined)?.banners ?? [];
  for (const banner of banners) {
    deps.stdout("!".repeat(banner.length > 72 ? 72 : banner.length));
    deps.stdout(banner);
    deps.stdout("!".repeat(banner.length > 72 ? 72 : banner.length));
  }
}

/** Wraps an admin-socket call with the shared error -> exit-code mapping. */
async function withAdminRequest(
  deps: CliDeps,
  method: string,
  path: string,
  body: unknown,
  onOk: (responseBody: unknown) => void,
  opts: { timeoutMs?: number; readableErrors?: boolean } = {},
): Promise<void> {
  try {
    const res = await adminRequest(deps.adminSocketPath, method, path, body, opts.timeoutMs);
    if (res.status < 200 || res.status >= 300) {
      const message = (res.body as { message?: string } | undefined)?.message;
      if (opts.readableErrors && message) {
        deps.stderr(`error: ${message}`);
        process.exitCode = res.status === 404 ? EXIT_CODES.notFound : res.status === 400 ? EXIT_CODES.usage : res.status === 409 ? EXIT_CODES.refused : EXIT_CODES.internalError;
        return;
      }
      deps.stderr(`error: admin socket returned ${res.status}: ${JSON.stringify(res.body)}`);
      process.exitCode = EXIT_CODES.internalError;
      return;
    }
    process.exitCode = EXIT_CODES.ok;
    onOk(res.body); // may override process.exitCode (e.g. audit tail --verify on tamper detection)
  } catch (err) {
    if (err instanceof AdminSocketUnreachableError) {
      deps.stderr(`error: orchestrator admin socket unreachable: ${err.message}`);
      process.exitCode = EXIT_CODES.daemonUnreachable;
      return;
    }
    deps.stderr(`error: ${(err as Error).message}`);
    process.exitCode = EXIT_CODES.internalError;
  }
}

/** Builds the commander program. Exported separately from execution so tests can drive it without process.exit. */
export function buildProgram(deps: CliDeps): Command {
  const program = new Command();
  program
    .name("wanfwctl")
    .description("wanfw control CLI. Start with `wanfwctl status`; `wanfwctl doctor` when something is wrong.\nOn the host, `wanfwctl upgrade` also rebuilds and restarts wanfw from this checkout.");
  program.exitOverride(); // let callers catch instead of the default process.exit

  program
    .command("status")
    .description("Show framework health and where the proxy is reachable (what to forward your router to)")
    .option("--json", "print the raw status document")
    .action(async (opts: { json?: boolean }) => {
      await withAdminRequest(deps, "GET", "/status", undefined, (body) => {
        deps.stdout(opts.json ? JSON.stringify(body, null, 2) : formatStatus(body as StatusBody));
      });
    });

  const key = program.command("key").description("The audit-log signing key: show, rotate, import");

  key
    .command("show")
    .description("Print the current signing public key (PEM)")
    .action(async () => {
      await withAdminRequest(deps, "GET", "/key", undefined, (body) => {
        deps.stdout((body as { publicKeyPem: string }).publicKeyPem.trim());
      });
    });

  key
    .command("rotate")
    .description("Generate a new signing key and re-sign all live trust/grant/approval records")
    .action(async () => {
      await withAdminRequest(deps, "POST", "/key/rotate", undefined, (body) => {
        deps.stdout(`rotated. new public key:\n${(body as { publicKeyPem: string }).publicKeyPem.trim()}`);
      });
    });

  key
    .command("import")
    .description("Replace signing key custody with a PKCS8 PEM read from stdin")
    .action(async () => {
      const privateKeyPem = await (deps.readStdin ?? readAllStdin)();
      if (!privateKeyPem.trim()) {
        deps.stderr("error: no key material on stdin");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      await withAdminRequest(deps, "POST", "/key/import", { privateKeyPem }, (body) => {
        deps.stdout(`imported. new public key:\n${(body as { publicKeyPem: string }).publicKeyPem.trim()}`);
      });
    });

  const audit = program.command("audit").description("The tamper-evident audit log");

  audit
    .command("tail")
    .description("Print audit log entries")
    .option("--verify", "recompute the hash chain and check checkpoint signatures")
    .action(async (opts: { verify?: boolean }) => {
      if (opts.verify) {
        await withAdminRequest(deps, "POST", "/audit/verify", undefined, (body) => {
          const result = body as { valid: boolean; entryCount: number; failedAtSeq?: number; reason?: string };
          if (result.valid) {
            deps.stdout(`ok: ${result.entryCount} entries, chain verified`);
          } else {
            deps.stderr(`TAMPER DETECTED at seq ${result.failedAtSeq}: ${result.reason}`);
            process.exitCode = EXIT_CODES.refused;
          }
        });
        return;
      }
      await withAdminRequest(deps, "GET", "/audit", undefined, (body) => {
        const { entries } = body as { entries: unknown[] };
        for (const entry of entries) {
          deps.stdout(JSON.stringify(entry));
        }
      });
    });

  const plugin = program.command("plugin").description("Plugins: list, inspect, trust, untrust, invoke");

  plugin
    .command("list")
    .description("List trusted plugins, or pending staged bundles")
    .option("--pending", "list staged bundles awaiting trust instead of already-trusted plugins")
    .action(async (opts: { pending?: boolean }) => {
      const path = opts.pending ? "/plugins?pending=true" : "/plugins";
      await withAdminRequest(deps, "GET", path, undefined, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  plugin
    .command("show <id>")
    .description("Show a trusted plugin's manifest and granted capabilities")
    .action(async (id: string) => {
      await withAdminRequest(deps, "GET", `/plugins/${encodeURIComponent(id)}`, undefined, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  plugin
    .command("trust [idAtHash]")
    .description("Trust a staged bundle (id@sha256), or all built-ins with --builtin-all")
    .option("--builtin-all", "batch-trust every production built-in this image ships")
    .option("--include-test-only", "with --builtin-all, also trust test-only built-ins (dns-mock) -- test harnesses only, never a real deployment")
    .option("--yes", "skip the confirmation prompt (required for non-interactive use)")
    .action(async (idAtHash: string | undefined, opts: { builtinAll?: boolean; includeTestOnly?: boolean; yes?: boolean }) => {
      if (opts.builtinAll) {
        if (!opts.yes) {
          deps.stdout("Re-run with --yes to confirm batch-trusting every built-in plugin.");
          process.exitCode = EXIT_CODES.usage;
          return;
        }
        const body = opts.includeTestOnly ? { includeTestOnly: true } : undefined;
        await withAdminRequest(deps, "POST", "/plugins/trust-builtins", body, (body) => {
          deps.stdout(JSON.stringify(body, null, 2));
        });
        return;
      }

      if (!idAtHash || !idAtHash.includes("@")) {
        deps.stderr("usage: wanfwctl plugin trust <id>@<sha256> [--yes]");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      const [id, sha256] = idAtHash.split("@", 2) as [string, string];
      if (!opts.yes) {
        deps.stdout(`Re-run with --yes to confirm trusting ${id}@${sha256} after reviewing its capability requests.`);
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      await withAdminRequest(deps, "POST", "/plugins/trust", { id, sha256 }, (body) => {
        const result = body as {
          grantedCaps: string[];
          upgradeDiff?: { added: Array<{ cap: string }>; removed: Array<{ cap: string }>; scopeChanged?: Array<{ cap: string }> };
        };
        deps.stdout(`trusted ${id}@${sha256}. capabilities: ${result.grantedCaps.join(", ")}`);
        const diff = result.upgradeDiff;
        if (diff && (diff.added.length || diff.removed.length || diff.scopeChanged?.length)) {
          deps.stdout(`upgrade diff: +${diff.added.length} -${diff.removed.length} capabilities, ${diff.scopeChanged?.length ?? 0} scope change(s)`);
          for (const c of diff.added) deps.stdout(`  + ${c.cap}`);
          for (const c of diff.removed) deps.stdout(`  - ${c.cap} (grant revoked)`);
          for (const c of diff.scopeChanged ?? []) deps.stdout(`  ~ ${c.cap} (scope changed)`);
        }
      });
    });

  plugin
    .command("untrust <id>")
    .description("Revoke trust in a plugin; subsequent plans referencing it fail validation")
    .option("--yes", "skip the confirmation prompt (required for non-interactive use)")
    .action(async (id: string, opts: { yes?: boolean }) => {
      if (!opts.yes) {
        deps.stdout(`Re-run with --yes to confirm untrusting ${id}.`);
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      await withAdminRequest(deps, "POST", "/plugins/untrust", { id }, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  plugin
    .command("invoke <id> <task> [inputJson]")
    .description("Run a trusted plugin's task by hand (debugging; the reconciler normally does this)")
    .option("--wall-ms <n>", "wall-clock timeout in milliseconds (default: the orchestrator's per-task limit, e.g. 15 min for cert.ensure)", (v) => parseInt(v, 10))
    .action(async (id: string, task: string, inputJson: string | undefined, opts: { wallMs?: number }) => {
      let input: unknown = {};
      if (inputJson) {
        try {
          input = JSON.parse(inputJson);
        } catch {
          deps.stderr("error: inputJson must be valid JSON");
          process.exitCode = EXIT_CODES.usage;
          return;
        }
      }
      await withAdminRequest(
        deps,
        "POST",
        `/plugins/${encodeURIComponent(id)}/invoke`,
        // Limits default to the orchestrator's own per-task table
        // (orchestrator/src/trust/limits.ts); only an explicit --wall-ms is sent.
        { task, input, ...(opts.wallMs !== undefined ? { limits: { wallMs: opts.wallMs } } : {}) },
        (body) => {
          deps.stdout(JSON.stringify(body, null, 2));
        },
      );
    });

  program
    .command("services")
    .description("List services: phase, hostname, container, certificate, and what's wrong")
    .option("--json", "print the raw status documents")
    .action(async (opts: { json?: boolean }) => {
      await withAdminRequest(deps, "GET", "/services", undefined, (body) => {
        const services = (body as { services?: ServiceStatus[] }).services ?? [];
        deps.stdout(opts.json ? JSON.stringify(services, null, 2) : formatServices(services));
      });
    });

  program
    .command("service")
    .description("Show one service's details")
    .command("show <serviceId>")
    .option("--json", "print the raw status document")
    .action(async (serviceId: string, opts: { json?: boolean }) => {
      // The update lines are a bonus: an orchestrator without the updater (or a hiccup) mustn't break `service show`.
      const updates = await adminRequest(deps.adminSocketPath, "GET", "/updates", undefined)
        .then((r) => (r.status === 200 ? (r.body as UpdatesBody) : undefined))
        .catch(() => undefined);
      await withAdminRequest(deps, "GET", `/services/${encodeURIComponent(serviceId)}`, undefined, (body) => {
        const update = updates?.services.find((s) => s.serviceId === serviceId);
        if (opts.json) {
          deps.stdout(JSON.stringify(update ? { ...(body as object), updates: update } : body, null, 2));
          return;
        }
        const lines = [formatService(body as ServiceStatus)];
        if (update && updates) lines.push(...formatServiceUpdate(update, updates.timeZone));
        deps.stdout(lines.join("\n"));
      });
    });

  program
    .command("updates")
    .description("Image updates: each service's update setting, last check, and whether a newer version is available")
    .option("--json", "print the raw update status")
    .action(async (opts: { json?: boolean }) => {
      await withAdminRequest(deps, "GET", "/updates", undefined, (body) => {
        deps.stdout(opts.json ? JSON.stringify(body, null, 2) : formatUpdates(body as UpdatesBody));
      }, { readableErrors: true });
    });

  program
    .command("update <target> [serviceId]")
    .description(
      "Install, check for, or undo image updates:\n" +
        "  wanfwctl update <service>            install the newer image now (checks first)\n" +
        "  wanfwctl update check [service]      ask the registry now (every service if none given)\n" +
        "  wanfwctl update rollback <service>   go back to the previous image, and skip the current one",
    )
    .action(async (target: string, serviceId: string | undefined) => {
      if (target === "check") {
        await withAdminRequest(
          deps,
          "POST",
          "/updates/check",
          serviceId ? { serviceId } : {},
          (body) => {
            const services = (body as { services?: ServiceUpdateStatus[] }).services ?? [];
            deps.stdout(formatUpdates({ generatedAt: new Date().toISOString(), timeZone: "local", services }));
          },
          { timeoutMs: UPDATE_TIMEOUT_MS, readableErrors: true },
        );
        return;
      }
      if (target === "rollback") {
        if (!serviceId) {
          deps.stderr("usage: wanfwctl update rollback <service>");
          process.exitCode = EXIT_CODES.usage;
          return;
        }
        await withAdminRequest(
          deps,
          "POST",
          `/updates/${encodeURIComponent(serviceId)}/rollback`,
          undefined,
          (body) => {
            deps.stdout(`Rolled back. ${(body as { detail: string }).detail}`);
          },
          { timeoutMs: UPDATE_TIMEOUT_MS, readableErrors: true },
        );
        return;
      }
      if (serviceId) {
        deps.stderr(`usage: wanfwctl update <service> | update check [service] | update rollback <service>`);
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      deps.stdout(`Checking ${target} for a newer image (downloading it may take a few minutes)...`);
      await withAdminRequest(
        deps,
        "POST",
        `/updates/${encodeURIComponent(target)}/apply`,
        undefined,
        (body) => {
          const outcome = body as { result: string; detail: string; from?: string; to?: string };
          if (outcome.result === "up-to-date") {
            deps.stdout(`Already up to date: ${outcome.detail}.`);
            return;
          }
          deps.stdout(`Updating ${target}: ${shortId(outcome.from)} -> ${shortId(outcome.to)}.`);
          deps.stdout("The container is being recreated. If the new version restarts, exits or turns unhealthy in the next 10 minutes, it's rolled back automatically.");
          deps.stdout(`Watch it with: wanfwctl service show ${target}`);
        },
        { timeoutMs: UPDATE_TIMEOUT_MS, readableErrors: true },
      );
    });

  program
    .command("logs <serviceId>")
    .description("Print a service container's recent logs")
    .option("--tail <n>", "how many lines", (v) => parseInt(v, 10), 200)
    .action(async (serviceId: string, opts: { tail: number }) => {
      const name = serviceId === "proxy" ? "wanfw-proxy" : `wanfw_${serviceId}`;
      await withAdminRequest(deps, "GET", `/containers/${encodeURIComponent(name)}/logs?tail=${opts.tail}`, undefined, (body) => {
        deps.stdout((body as { logs?: string }).logs ?? "");
      });
    });

  program
    .command("reconcile")
    .description("Reconcile now instead of waiting for the next change or the 60s timer")
    .action(async () => {
      await withAdminRequest(deps, "POST", "/reconcile", undefined, () => {
        deps.stdout("Reconcile requested -- `wanfwctl status` shows the result in a few seconds.");
      });
    });

  program
    .command("approve [serviceId]")
    .description("Review and approve a service that's waiting for host access (bind mounts, devices, host networking, ...)")
    .option("--yes", "approve without asking (still prints what is being approved)")
    .action(async (serviceId: string | undefined, opts: { yes?: boolean }) => {
      const listRes = await adminRequest(deps.adminSocketPath, "GET", "/plans?pending=true", undefined).catch((err: Error) => err);
      if (listRes instanceof Error) {
        deps.stderr(`error: orchestrator admin socket unreachable: ${listRes.message}`);
        process.exitCode = EXIT_CODES.daemonUnreachable;
        return;
      }
      const pending = ((listRes.body as { plans?: PendingPlan[] } | undefined)?.plans ?? []).filter((p) => !p.approved);
      if (pending.length === 0) {
        deps.stdout("Nothing is waiting for approval.");
        return;
      }
      let target = serviceId ? pending.find((p) => p.serviceId === serviceId) : pending.length === 1 ? pending[0] : undefined;
      if (serviceId && !target) {
        deps.stderr(`error: '${serviceId}' isn't waiting for approval. Waiting: ${pending.map((p) => p.serviceId).join(", ")}`);
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      if (!target) {
        deps.stdout("Waiting for approval:");
        pending.forEach((p, i) => deps.stdout(`  ${i + 1}) ${p.serviceId}`));
        if (opts.yes) {
          deps.stderr("error: name the service to approve (wanfwctl approve <service> --yes)");
          process.exitCode = EXIT_CODES.usage;
          return;
        }
        const answer = (await (deps.prompt ?? defaultPrompt)("Which one? (number or name, Enter to cancel) ")).trim();
        target = pending.find((p, i) => p.serviceId === answer || String(i + 1) === answer);
        if (!target) {
          deps.stdout("Nothing approved.");
          return;
        }
      }

      deps.stdout("");
      deps.stdout(`Service:      ${target.serviceId}${target.stale ? "  (from an earlier check -- this service is failing right now)" : ""}`);
      deps.stdout(`It asks for:  ${target.humanRendering}`);
      deps.stdout("");
      printBanners(deps, target);
      if (!opts.yes) {
        const answer = (await (deps.prompt ?? defaultPrompt)(`Approve exactly this for ${target.serviceId}? [y/N] `)).trim().toLowerCase();
        if (answer !== "y" && answer !== "yes") {
          deps.stdout("Nothing approved.");
          return;
        }
      }
      // Approve by the exact projection hash shown above: if the service's
      // request changed in the meantime, this approval doesn't cover it.
      await withAdminRequest(deps, "POST", "/plans/approve", { projectionHash: target.projectionHash }, () => {
        deps.stdout(`Approved. ${target!.serviceId} will start within a few seconds -- watch it with \`wanfwctl status\`.`);
        deps.stdout(`(Undo with: wanfwctl plan revoke ${target!.projectionHash})`);
      });
    });

  const plan = program.command("plan").description("Approvals in detail: list, show, approve by hash, revoke (see also `wanfwctl approve`)");

  plan
    .command("list")
    .description("List gated plans (pending approval, or all)")
    .option("--pending", "list only plans awaiting approval")
    .action(async (opts: { pending?: boolean }) => {
      const path = opts.pending ? "/plans?pending=true" : "/plans";
      await withAdminRequest(deps, "GET", path, undefined, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  plan
    .command("show <serviceId>")
    .description("Show a gated plan's human-rendered projection")
    .action(async (serviceId: string) => {
      await withAdminRequest(deps, "GET", `/plans/${encodeURIComponent(serviceId)}`, undefined, (body) => {
        printBanners(deps, body);
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  plan
    .command("approve")
    .description("Approve a pending powerful plan, by service id or exact projection hash")
    .option("--service <id>", "approve by service id (the currently pending plan for that service)")
    .option("--hash <projectionHash>", "approve by exact projection hash")
    .action(async (opts: { service?: string; hash?: string }) => {
      if (!opts.service && !opts.hash) {
        deps.stderr("usage: wanfwctl plan approve (--service <id> | --hash <projectionHash>)");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      if (opts.service) {
        // T6.1: print catastrophic-grant / self-exposure banners before the
        // approval takes effect, not just when browsing with `plan show`.
        const res = await adminRequest(deps.adminSocketPath, "GET", `/plans/${encodeURIComponent(opts.service)}`, undefined).catch(() => undefined);
        if (res && res.status >= 200 && res.status < 300) printBanners(deps, res.body);
      }
      await withAdminRequest(
        deps,
        "POST",
        "/plans/approve",
        { serviceId: opts.service, projectionHash: opts.hash },
        (body) => {
          deps.stdout(JSON.stringify(body, null, 2));
        },
      );
    });

  plan
    .command("revoke <projectionHash>")
    .description("Revoke an approval; the plan parks again on the next reconcile")
    .action(async (projectionHash: string) => {
      await withAdminRequest(deps, "POST", "/plans/revoke", { projectionHash }, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  const secret = program.command("secret").description("Secrets (e.g. DNS credentials); values only via stdin, never as arguments");

  secret
    .command("list")
    .description("List secret names and last-rotated timestamps (never values)")
    .action(async () => {
      await withAdminRequest(deps, "GET", "/secrets", undefined, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  secret
    .command("set <name> [rejectedValueArg...]")
    .description("Set a secret's value, read from stdin (e.g. `echo -n VALUE | wanfwctl secret set <plugin>/<name>`)")
    .action(async (name: string, rejectedValueArg: string[]) => {
      // The value must never appear on argv (shell history, `ps`, process
      // listings all leak it) -- this catches `secret set <name> <value>`
      // and fails loudly rather than silently accepting/ignoring it.
      if (rejectedValueArg.length > 0) {
        deps.stderr("error: the secret value must be piped via stdin, not passed as an argument");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      const value = await (deps.readStdin ?? readAllStdin)();
      if (!value.trim()) {
        deps.stderr("error: no value on stdin");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      await withAdminRequest(deps, "POST", "/secrets", { name, value }, () => {
        deps.stdout(`set ${name}`);
      });
    });

  secret
    .command("unset <name>")
    .description("Remove a secret")
    .action(async (name: string) => {
      await withAdminRequest(deps, "POST", "/secrets/unset", { name }, () => {
        deps.stdout(`unset ${name}`);
      });
    });

  const cert = program.command("cert").description("Certificates: list, renew, rollback");

  cert
    .command("list")
    .description("List stored certs: names, expiry, and renewal status")
    .option("--json", "print the raw document")
    .action(async (opts: { json?: boolean }) => {
      await withAdminRequest(deps, "GET", "/certs", undefined, (body) => {
        deps.stdout(opts.json ? JSON.stringify(body, null, 2) : formatCertList(body as CertListBody));
      });
    });

  cert
    .command("renew <name>")
    .description("Retry a cert's issuance now (clears its failure backoff); never re-issues a healthy cert early")
    .action(async (name: string) => {
      await withAdminRequest(deps, "POST", `/certs/${encodeURIComponent(name)}/renew`, undefined, () => {
        deps.stdout(`retrying ${name} -- watch \`wanfwctl cert list\``);
      });
    });

  cert
    .command("rollback <name>")
    .description("Roll back a cert to its previous generation")
    .action(async (name: string) => {
      await withAdminRequest(deps, "POST", `/certs/${encodeURIComponent(name)}/rollback`, undefined, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  const framework = program
    .command("framework")
    .description("The framework document (domain, roles, network); `wanfwctl init` writes it");

  framework
    .command("show")
    .description("Show the current framework document, or null if none has ever been set")
    .action(async () => {
      await withAdminRequest(deps, "GET", "/framework", undefined, (body) => {
        deps.stdout(JSON.stringify(body, null, 2));
      });
    });

  framework
    .command("set")
    .description("Set the framework document, read as JSON from stdin (e.g. `wanfwctl framework set < framework.json`)")
    .action(async () => {
      const raw = await (deps.readStdin ?? readAllStdin)();
      let doc: unknown;
      try {
        doc = JSON.parse(raw);
      } catch {
        deps.stderr("error: stdin is not valid JSON");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      await withAdminRequest(deps, "POST", "/framework", doc, () => {
        deps.stdout("framework document set");
      });
    });

  const config = program.command("config").description("Framework-wide settings");

  config
    .command("set <key> <value>")
    .description(
      "Set a framework-wide setting. Keys: strictApprovals=<powerful|all>, certs.mode=<per-service|wildcard>,\n" +
        "updates.mode=<off|notify|auto>, updates.check=<hourly|6h|daily|weekly>, updates.window=<HH:MM-HH:MM|none>\n" +
        "(the updates.* keys are defaults for services that don't set their own)",
    )
    .action(async (key: string, value: string) => {
      const allowed: Record<string, string[]> = {
        strictApprovals: ["powerful", "all"],
        "certs.mode": ["per-service", "wildcard"],
        "updates.mode": ["off", "notify", "auto"],
        "updates.check": ["hourly", "6h", "daily", "weekly"],
      };
      const isWindow = key === "updates.window";
      if (!allowed[key] && !isWindow) {
        deps.stderr(`error: unknown config key '${key}' (supported: ${[...Object.keys(allowed), "updates.window"].join(", ")})`);
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      if (isWindow && value !== "none" && !/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
        deps.stderr("error: updates.window must look like 03:00-05:00 (24-hour, host time zone), or 'none'");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      if (!isWindow && !allowed[key]!.includes(value)) {
        deps.stderr(`error: ${key} must be ${allowed[key]!.map((v) => `'${v}'`).join(" or ")}`);
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      const getRes = await adminRequest(deps.adminSocketPath, "GET", "/framework", undefined);
      const framework = (getRes.body as { framework: { spec?: Record<string, unknown> } | null }).framework;
      if (!framework) {
        deps.stderr("error: no framework document yet -- run `wanfwctl init` first");
        process.exitCode = EXIT_CODES.usage;
        return;
      }
      const spec = framework.spec ?? {};
      const nested = (section: string, field: string, fieldValue: string | undefined) => {
        const current = { ...((spec[section] as Record<string, unknown> | undefined) ?? {}) };
        if (fieldValue === undefined) delete current[field];
        else current[field] = fieldValue;
        return { ...framework, spec: { ...spec, [section]: current } };
      };
      const updated =
        key === "certs.mode"
          ? nested("certs", "mode", value)
          : key.startsWith("updates.")
            ? nested("updates", key.slice("updates.".length), isWindow && value === "none" ? undefined : value)
            : { ...framework, spec: { ...spec, [key]: value } };
      await withAdminRequest(deps, "POST", "/framework", updated, () => {
        deps.stdout(`${key} set to '${value}'`);
        if (key === "certs.mode") {
          deps.stdout("New certificates are issued one at a time over the next minutes; existing ones keep serving each route until its replacement is ready.");
        }
        if (key === "updates.mode" && value === "auto") {
          deps.stdout(
            "Services that need host access (bind mounts, devices, ...) and don't set their own mode now show as waiting for approval: auto-updates are part of what you approve. They keep running as they are until you run `wanfwctl approve <service>`.",
          );
        }
      });
    });

  program
    .command("init")
    .description("Setup wizard: domain, cert mode, DNS credentials (checked live), networking; prints the next steps and a web UI setup token")
    .action(async () => {
      process.exitCode = await runInit({
        adminSocketPath: deps.adminSocketPath,
        stdout: deps.stdout,
        stderr: deps.stderr,
        prompt: deps.prompt ?? defaultPrompt,
        promptSecret: deps.prompt ?? secretPrompt,
        hostNetwork: hostNetworkFromEnv(),
      });
    });

  program
    .command("uninstall")
    .description(
      "Remove every wanfw.managed Docker object `docker compose down` can't see (proxy container, exposure network, per-service networks; volumes only with --remove-volumes)",
    )
    .option("--remove-volumes", "also remove wanfw-managed volumes (destroys service data -- irreversible)")
    .option("--yes", "skip the confirmation prompt (required for non-interactive use)")
    .action(async (opts: { removeVolumes?: boolean; yes?: boolean }) => {
      const planRes = await adminRequest(deps.adminSocketPath, "POST", "/uninstall", {
        removeVolumes: opts.removeVolumes,
        dryRun: true,
      }).catch((err) => {
        if (err instanceof AdminSocketUnreachableError) {
          deps.stderr(`error: orchestrator admin socket unreachable: ${err.message}`);
          process.exitCode = EXIT_CODES.daemonUnreachable;
        } else {
          deps.stderr(`error: ${(err as Error).message}`);
          process.exitCode = EXIT_CODES.internalError;
        }
        return undefined;
      });
      if (!planRes) return;
      if (planRes.status === 501) {
        deps.stderr("error: no Docker client is configured on the orchestrator -- nothing to uninstall");
        process.exitCode = EXIT_CODES.internalError;
        return;
      }
      if (planRes.status < 200 || planRes.status >= 300) {
        deps.stderr(`error: admin socket returned ${planRes.status}: ${JSON.stringify(planRes.body)}`);
        process.exitCode = EXIT_CODES.internalError;
        return;
      }

      const plan = planRes.body as { containers: string[]; networks: string[]; volumes: string[] };
      if (plan.containers.length === 0 && plan.networks.length === 0 && plan.volumes.length === 0) {
        deps.stdout("nothing to remove -- no wanfw.managed Docker objects found.");
        deps.stdout("Next: run `docker compose down` (add `-v` for a full wipe) to remove the compose-declared containers/volumes.");
        return;
      }

      deps.stdout("This will remove the following Docker objects that `docker compose down` cannot see:");
      for (const name of plan.containers) deps.stdout(`  container: ${name}`);
      for (const name of plan.networks) deps.stdout(`  network:   ${name}`);
      if (opts.removeVolumes) {
        for (const name of plan.volumes) deps.stdout(`  volume:    ${name} (DATA WILL BE DESTROYED)`);
      } else {
        deps.stdout("  (volumes left alone -- re-run with --remove-volumes to also destroy service data)");
      }

      if (!opts.yes) {
        const prompt = deps.prompt ?? defaultPrompt;
        const answer = await prompt("Proceed? [y/N] ");
        if (!/^y(es)?$/i.test(answer.trim())) {
          deps.stdout("aborted.");
          return;
        }
      }

      await withAdminRequest(
        deps,
        "POST",
        "/uninstall",
        { removeVolumes: opts.removeVolumes, dryRun: false },
        (body) => {
          const result = body as { containers: string[]; networks: string[]; volumes: string[] };
          deps.stdout(
            `removed ${result.containers.length} container(s), ${result.networks.length} network(s), ${result.volumes.length} volume(s).`,
          );
          deps.stdout("");
          deps.stdout("Next: run `docker compose down` to remove the remaining compose-declared containers/volumes");
          deps.stdout("(add `-v` there too for a full wipe of state/certs/secrets).");
        },
      );
    });

  program
    .command("doctor")
    .description("Check everything (pluginhost, reconcile, services, certs, proxy, network, DNS, DNS credentials), with the fix for each failure")
    .action(async () => {
      await withAdminRequest(deps, "GET", "/doctor", undefined, (body) => {
        const checks = (body as { checks: Array<{ name: string; status: string; message: string }> }).checks;
        const symbol: Record<string, string> = { pass: "[pass]", fail: "[FAIL]", warn: "[warn]", info: "[info]", skip: "[skip]" };
        for (const check of checks) {
          deps.stdout(`${symbol[check.status] ?? `[${check.status}]`} ${check.name}: ${check.message}`);
        }
        if (checks.some((c) => c.status === "fail")) {
          process.exitCode = EXIT_CODES.validationFailure;
        }
      });
    });

  return program;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const program = buildProgram(deps);
  process.exitCode = EXIT_CODES.ok;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (err) {
    // commander throws on --help/unknown command when exitOverride() is set
    const code = (err as { exitCode?: number }).exitCode;
    return code === 0 ? EXIT_CODES.ok : EXIT_CODES.usage;
  }
  return process.exitCode as number;
}
