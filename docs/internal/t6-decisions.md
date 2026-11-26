# T6 decisions — admin-surface features (plugin status contract, cert force-retry, container observability)

Three design decisions made while adding the T6 admin-surface features. Each
one bends or extends a previously stated rule, so the reasoning is recorded
here the same way `t5.3-decisions.md` recorded its cutover decisions.

---

## Decision 1: `POST /certs/:name/force-retry` lives on the **status socket**, despite ADR-6's "mutations are CLI-only"

**Decision.** Manual cert-renewal retry is a status-socket route (tier1 gets a
button), not a `wanfwctl` command. It is classified as a *nudge-class trigger*
— the same category as `POST /nudge` — not a security mutation.

**What it does, exactly.** `clearRenewalBackoff(certsDir, name)`
(`certs/store.ts`) rewrites `renewal-state.json` to
`{ consecutiveFailures: 0 }`, preserving `lastSuccessAt` and `lastError`
(so the UI keeps showing *why* it was failing until the next attempt
resolves) and dropping `lastAttemptAt` (which is what makes
`computeRenewalDecision` eligible immediately). Then it fires a reconcile
via its own trigger source (`cert-force-retry`).

**What it deliberately cannot do.**
- It cannot force early renewal of a healthy cert: the scheduler's
  `not-yet-due` branch reads only `storedAt`, which force-retry never
  touches. "Reissue now regardless" would be a genuinely powerful mutation
  (it consumes ACME rate limits and rotates a served key for no operational
  reason) and belongs on admin.sock/wanfwctl if it's ever wanted.
- It cannot mint, delete, or read anything: no cert bytes, no keys, no
  secrets, no Docker. Only known cert names (from `listCerts`) or the
  wildcard name are accepted — arbitrary names 404 without writing state.

**Why it's acceptable on this socket.** Worst case, a compromised tier1
makes the renewal loop retry sooner than its backoff schedule. That is
rate-limited twice over: the reconcile engine coalesces triggers
(single-flight), and the ACME server enforces its own rate limits. The
failure mode is "slightly noisier retries," not privilege escalation. Every
force-retry is audit-logged (`cert.force-retry`).

**Enforcement change.** The status-socket allowlist test previously only
rejected PUT/DELETE/PATCH; a rogue POST could have slipped in silently. As
part of this amendment the test now **pins the exact POST set** to
`/validate`, `/nudge`, `/certs/:name/force-retry` — adding any future POST
requires editing that assertion on purpose, with a decision note like this
one.

---

## Decision 2: `status.report` trust model — structural type check + orchestrator stamping, no capability grant

**Decision.** The new `status.report` host API method (the per-plugin-type
status contract) is **baseline**: no capability grant, following the
`ipam.*`/`net.probeNetwork` precedent of a *structural* check via
`callingPluginTypes()` — a plugin may only report status as a type its own
trusted manifest declares, and the report must validate against that type's
JSON Schema (`PLUGIN_STATUS_SCHEMAS` in core-schemas, compiled once at
dispatcher build).

**Why no grant.** Reporting your own status is not a powerful action — it
writes a single JSON file in the plugin's own name under
`wanfw_status/plugins/<id>.json`, readable by tier1 the same way service
status docs already are. Requiring a grant would add CLI approval friction
to every plugin for zero security benefit.

**Why stamping.** The stored doc's `pluginId` and `receivedAt` are stamped
by the orchestrator, never taken from the report (same posture as
invariant #8: nothing identity-shaped is trusted from the invocation
payload). The per-type schemas set `additionalProperties: false`, so a
report that tries to smuggle `pluginId`/`receivedAt` fails validation
outright.

**Lifecycle.** Status docs are a projection, GC'd by the observe stage for
plugins no longer trusted — untrust triggers a reconcile, so no extra hook
in the untrust path was needed.

---

## Decision 3: container logs/stats are status-socket reads, scoped structurally to managed containers

**Decision.** `GET /containers/:name/logs` and `GET /containers/:name/stats`
are read-only status-socket routes. The handler resolves the name via
`findManagedContainerByName` — a Docker-API query filtered on
`wanfw.managed=true` — and operates on the returned container id.
Unmanaged containers are **structurally invisible** (the same doctrine the
observe stage's GC uses): a bystander container's name simply 404s, and no
code path exists that passes an arbitrary name to dockerode.

**Bounds.** `tail` is clamped to 1..1000 (default 200); stats are a one-shot
snapshot (`stream: false`), not a subscription. Neither route can write,
exec, or attach.
