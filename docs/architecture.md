# Architecture

wanfw is three containers and a reconcile loop. This page explains how a change in the web UI becomes a running container behind HTTPS, and where everything lives. [threat-model.md](threat-model.md) explains *why* the boundaries are where they are.

## The containers

```
             LAN :8443                                     WAN :443/:80
                │                                               │
        ┌───────▼───────┐   status socket     ┌─────────────────▼─────┐
        │    tier1      │──(read-only, plus ──▶│     wanfw-proxy       │
        │   web UI      │  validate / nudge)   │  Caddy, created by    │
        └───────┬───────┘          │           │  the orchestrator     │
   writes service docs             │           └──────────┬────────────┘
                │           ┌──────▼───────┐  creates      │ wanfw_svc_<id>
        wanfw_desired ─────▶│ orchestrator │──────────────▶│ networks
                            │ docker.sock, │  containers   │
     wanfwctl ──admin sock─▶│ no network   │               ▼
     (docker exec)          └──────┬───────┘        your services
                                   │ plugin socket
                            ┌──────▼───────┐
                            │  pluginhost  │── outbound only: ACME, DNS APIs
                            │ runs plugins │
                            └──────────────┘
```

- **tier1** (Next.js) is the only thing on your LAN. It writes service documents into the `wanfw_desired` volume and reads status. It has no Docker socket and no admin socket. On the status socket it can read, ask for a validation, nudge a reconcile and retry a certificate, and nothing else. A compromised tier1 can propose a service, but powerful requests still wait for an approval it can't give.
- **orchestrator** holds `/var/run/docker.sock` and has **no network at all** (`network_mode: none`). It runs the reconcile loop and the certificate job, and checks every plan against the grants of the plugin that produced it before calling Docker. It owns three sockets:
  - **status**: read-mostly, for tier1;
  - **admin**: for `wanfwctl`, reachable only via `docker exec`;
  - **plugin**: for the pluginhost.
- **pluginhost** spawns each plugin task as a sandboxed child process with CPU, memory and time limits. Plugins never touch Docker: they return plans (container specs, network plans, proxy config) or call narrow host APIs (`secrets.get`, `dns.record.write`, `certs.store`). Each call is checked against that plugin's grants.
- **wanfw-proxy** (Caddy) isn't in the compose file. The orchestrator creates it, attaches it to the exposure network (bridge with published ports, or macvlan with a pinned IP and MAC) and to each service's own network, and reloads its config only when it actually changes.

Every service gets its own `wanfw_svc_<id>` network. Only the proxy joins all of them, so services can't reach each other.

## Plugins and roles

The framework document binds plugins to **roles**:

| Role | Built-in plugin | Does |
|---|---|---|
| `networkProvider` | `network-bridge` / `network-macvlan` | Plans the exposure network |
| `proxyEngine` | `proxy-caddy` | Renders the proxy config (one site per hostname, each with its own certificate) |
| `dnsProvider` | `dns-namecheap` | Writes `_acme-challenge` TXT records |
| `certIssuer` | `cert-letsencrypt-dns01` | Runs ACME orders through the DNS provider and stores certificates |
| (per service) | `deploy-docker` | Turns a service document into a container spec |

A plugin only runs once it's **trusted**. Trust pins its exact bytes (SHA-256) and the capabilities its manifest asks for, such as `docker.mount.bind`, `secrets.read` scoped to `dns-namecheap/*`, or `dns.record.write` scoped to a zone. Built-ins are trusted by `wanfwctl init` and re-trust themselves when an upgraded image ships new bytes. Third-party bundles need an explicit `wanfwctl plugin trust`.

## The reconcile loop

The loop runs on every desired-state change, on `wanfwctl reconcile` or a nudge, after a certificate is issued or an image update moves a service's image, and every 60 seconds. Runs never overlap, and triggers that arrive mid-run are coalesced into the next one.

| Stage | What happens |
|---|---|
| **load** | Read the framework document and every service document. A bad service document fails only that service. |
| **resolve** | Pick the plugin for each role and service; check they're trusted. |
| **plan** | Ask plugins for plans: the exposure network, each service's container, the proxy config. Validate hostnames. Work out which certificates are needed (per the cert mode) and which certificate serves each route. |
| **validate** | Check each plan field by field against the producing plugin's grants. A request the plugin isn't granted fails that service. |
| **gate** | Powerful plans (bind mounts, devices, ...) without a matching approval are parked as `pending-approval`. The approval is bound to a hash of the plan's powerful content. |
| **execute** | Create or update networks, the proxy and service containers. Each service is done on its own; a failure keeps that service's old container and route. |
| **observe** | Always runs, even after a failure. Writes per-service status (container state, health, certificate, last error) and `exposure.json` (the proxy's real address and forward lines), and garbage-collects objects nothing wants any more. GC is skipped entirely if any service document failed to load, so an unreadable file never deletes a running service. |

Only framework-wide failures stop a run: the framework document, the network plan, the proxy config, the proxy container, or the pluginhost being gone. Everything else is per-service. The framework is `degraded` while any service has a problem, and the problem is named.

## The certificate job

Issuance runs **outside** the reconcile loop, because one ACME order can take minutes while it waits for DNS propagation. Every 60 seconds, or when kicked by a change or a `cert renew`, the job looks at the certificates the plan stage says are needed and issues **at most one**:
- uncovered routes first;
- then names that changed;
- then renewals (30 days before expiry).

Orders are at least two minutes apart. Failures back off (1h, 4h, 12h, daily), and three different certificates failing at once pause issuance. After each attempt, any challenge records left behind are deleted.

A route always uses the best certificate available:
1. its own certificate;
2. else any stored, unexpired certificate that covers the hostname;
3. else Caddy's internal CA.

That's why switching cert modes or adding a service never leaves a route without a certificate.

The DNS provider writes go through the orchestrator's DNS broker, one at a time per zone. The Namecheap plugin rewrites the whole zone on every change (that's Namecheap's API), so it re-reads the zone first and refuses to write if anything besides the target record would change.

## The image update job

Each service runs one exact image, recorded by image id when it's first deployed. On upgrade from an older wanfw, the id it's already running is recorded, so nothing restarts. EXECUTE creates the container from that recorded image, and recreates it whenever the record changes. That's the only way a service changes version. A tag that now points somewhere else locally (a rebuild, a `docker pull`) changes nothing by itself.

The update job runs every minute, alongside the reconcile loop, and follows each service's update policy:
- It compares the local image for each tag with the recorded one (rebuilds).
- Once per check interval, one service per pass, it asks the registry for the tag's current digest. Docker makes the request (`/distribution`); the orchestrator still has no network of its own.
- With `auto`, inside the install window, it installs at most one update per pass: pull, move the record, trigger a reconcile.
- It watches a new version for 10 minutes. A restart, exit, unhealthy healthcheck or never coming up moves the record back, and that version is skipped.
- It removes images it replaced once nothing uses them, keeping the previous one 7 days after a good update.

Requests from `wanfwctl` and the web UI queue behind its passes.

For services that need approval, the update mode is part of the approval projection when it's `auto`, so turning auto on needs a new approval.

## Where state lives

| Volume | Written by | Holds |
|---|---|---|
| `wanfw_desired` | tier1 | Service documents (`services/<id>.json`); delete tombstones |
| `wanfw_state` | orchestrator | SQLite: trust, grants, approvals, the framework document, IP allocations, the reconcile journal, each service's exact image and update bookkeeping; the audit signing key |
| `wanfw_secrets` | orchestrator | DNS credentials, the ACME account key (only via the admin socket or a granted plugin) |
| `wanfw_certs` | orchestrator | Certificates by name and generation, plus per-certificate renewal state |
| `wanfw_status` | orchestrator | Framework, service, exposure and image-update status documents (read by tier1) |
| `wanfw_proxycfg` | orchestrator | The live Caddyfile (mounted into the proxy) |
| `wanfw_bundles` / `wanfw_staging` | orchestrator / tier1 | Trusted plugin bundles / uploaded, not-yet-trusted bundles |
| `wanfw_tier1state` | tier1 | The web UI's admin account and sessions |

Every Docker object wanfw creates carries `wanfw.managed=true` plus owner labels. Garbage collection and `wanfwctl uninstall` only ever touch objects with those labels.

## Code map

```
packages/core-schemas   JSON Schemas (framework, service, manifests), canonical JSON, hashing
packages/orchestrator   reconcile pipeline, renewal job, Docker client, trust/grants/approvals, sockets, doctor
packages/pluginhost     plugin supervisor and sandboxed child runner
packages/plugin-sdk     types and a host-API client for plugin authors
packages/tier1          the web UI
packages/wanfwctl       the CLI (runs inside the orchestrator container); deploy/wanfwctl wraps it
plugins/*               the built-in plugins
deploy/                 Dockerfiles, compose files, install.sh
test/integration        live-Docker suites
```
