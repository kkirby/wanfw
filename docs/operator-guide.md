# wanfw operator guide

wanfw is a composable framework for exposing self-hosted Docker services to the WAN behind automatic TLS, without giving up control of what's actually running. This guide walks a fresh Linux host with Docker through install, first-run setup, adding a service, and day-to-day operation.

If you just want the fastest path to a working system, read sections 1-4 and stop. The rest is reference material for when you need it.

## 1. Prerequisites

- A Linux host with Docker and Docker Compose (v2, the `docker compose` subcommand) installed.
- A domain you control, with the ability to add DNS records (wanfw currently ships one DNS provider plugin: Namecheap).
- Namecheap API credentials (API user, username, API key) with the domain's zone enabled for API access. Prefer a scoped/source-IP-restricted token if Namecheap's dashboard offers one for your account tier -- see `docs/threat-model.md` R3.
- Port 443 (and 80, for ACME's HTTP-01 fallback and redirect) forwarded to this host from your router, unless you're using macvlan mode (§5).

## 2. Install

```sh
git clone <this repo> wanfw && cd wanfw
docker compose -f deploy/docker-compose.yml up -d --build
```

This builds and starts three containers: `wanfw-tier1` (the web UI, LAN port 8443), `wanfw-orchestrator` (the only container holding `/var/run/docker.sock`, `network_mode: none` otherwise), and `wanfw-pluginhost` (runs plugin code, no Docker access of any kind). See `docs/threat-model.md` for why the trust boundaries are drawn this way.

Confirm all three are up:

```sh
docker compose -f deploy/docker-compose.yml ps
```

Each container reports a Docker healthcheck once ready (tier1 and pluginhost within ~10s, orchestrator once its admin socket is listening) -- `docker compose ps` shows `healthy` once settled.

## 3. Run the setup wizard

`wanfwctl` runs *inside* the orchestrator container -- there's no separate CLI binary to install. Every invocation is `docker exec -i wanfw-orchestrator wanfwctl-inner ...`; alias it if you'll be typing it often:

```sh
alias wanfwctl='docker exec -i wanfw-orchestrator wanfwctl-inner'
```

Run the wizard:

```sh
wanfwctl init
```

It will ask for, in order:

1. **Domain** (e.g. `example.tld`) and **ACME account email**.
2. **Namecheap DNS credentials** -- stored via the secrets store, never logged, never written to the desired-state files tier1 can read:
   - **API user**: the Namecheap account enabled for API access (Namecheap: Profile > Tools > API Access).
   - **Username**: the account that owns/manages the domain -- almost always the same value as API user (only differs for reseller/sub-account setups; if unsure, enter it again).
   - **API key**.
3. **Network provider**: bridge (default -- publishes 443/80 directly on the host) or macvlan (a dedicated LAN IP for the proxy; see §5 before choosing this). Choosing macvlan live-probes the interface against the real Docker daemon before anything is written.

Then a **review step** lists all three sections and asks you to confirm, or enter `1`/`2`/`3` to jump back and re-answer just that section (`q` aborts). If the macvlan probe fails, you land back at the review automatically -- fix the network section and confirm again rather than restarting the wizard from scratch.

Once confirmed, it batch-trusts the production plugin builtins, writes the framework document, and waits (up to 30s) for the first reconcile to bring the proxy up.

**Re-running `wanfwctl init` against an existing setup** prefills every prompt with its current value -- press Enter to keep it. DNS credentials can't be redisplayed (they're never readable back once stored), so instead each one that's already set becomes optional: Enter leaves it untouched, or type a new value to replace it. Fields that were never set are still required.

When it finishes, it prints:

```
--- Next steps ---
1. Point DNS: *.example.tld A <your WAN IP>
2. Forward WAN:443 (and :80) to this host's LAN IP.
3. Open http://<this-host-LAN-IP>:8443/setup and enter setup token: <token>
   (valid for 24h; re-run `wanfwctl init` to issue a new one)
```

Do exactly that, in order: DNS record, port-forward, then open `/setup` in a browser on the same LAN to set your tier1 admin password. These same instructions are also mirrored, read-only, on tier1's own "Setup instructions" page once you're logged in -- you don't need to keep the terminal scrollback around.

## 4. Add a service

Everything from here on happens in the tier1 web UI (`http://<host-LAN-IP>:8443`), not the CLI -- that split is deliberate (`docs/threat-model.md` G6/ADR-6): tier1 can *propose* changes, it can never *execute* anything powerful on its own.

1. Log in, go to **Services**, and add one. Give it an image, a hostname (the subdomain it'll be reachable at), and a backend port.
2. If the service needs nothing beyond an image and a port (a "baseline" deployment -- no bind mounts, no devices, no host networking, no privileged flag), it goes live within about a minute with zero further action. This is the §1.3 "second service in under a minute" bar.
3. If it needs something powerful -- a bind mount (e.g. a media library path), a device (e.g. `/dev/dri/renderD128` for hardware transcoding), host networking -- tier1 shows you the exact `wanfwctl plan approve --service <id>` command to run. It never has a button that does this itself; you paste that command into a real shell on the host.
4. Run the printed command:

```sh
wanfwctl plan approve --service jellyfin
```

If the plan touches something the framework classifies catastrophic (a Docker socket bind, `privileged`, `/dev/mem`, a raw disk device, host networking + `NET_ADMIN`) you'll see an unmissable banner ("**This grant is equivalent to root on the host**") before the approval takes effect. It's still approvable -- ADR-4's philosophy is that nothing is inexpressible -- just never silently so.

## 5. Network providers: bridge vs. macvlan

**Bridge** (default) publishes 443/80 directly on the host's own IP via standard Docker port publishing. Simplest option; works everywhere Docker itself works, including most VPS/cloud hosts where MAC-filtering would break macvlan.

**Macvlan** gives the proxy container its own dedicated IP directly on your LAN, bypassing the host's own network stack. Choose this if you want the proxy to have a stable LAN-routable address distinct from the host, or you're already running other macvlan-networked containers on the same interface. You'll need:

- The **host's LAN interface name** (run `ip route` on the host; the interface after `dev` on the default route line).
- A **reserved CIDR slice** outside your router's DHCP pool and not otherwise in use (e.g. `192.168.1.240/29` gives you 6 usable addresses) -- check your router's DHCP range first.
- Your **LAN gateway IP** (also visible in `ip route`).

If your LAN isn't a `/24` (e.g. `10.0.0.0/16`), add `"subnet": "10.0.0.0/16"` under `network.macvlan` in the framework document (`wanfwctl framework show`, edit, `wanfwctl framework set`); without it wanfw assumes the `/24` containing your gateway.

**Finding the proxy's address.** `wanfwctl status` prints it, together with the exact router forward lines:

```
Proxy exposure: network-macvlan (macvlan on eth0)
  proxy container: running
  proxy address:   192.168.1.240 (pinned)  MAC 02:42:c0:a8:01:f0
  forward on your router:
    WAN:443 -> 192.168.1.240:443
    WAN:80 -> 192.168.1.240:80
```

The same information is in tier1 and in `wanfwctl doctor`'s `exposure` check. The address is **pinned**: wanfw creates the proxy at exactly that IP and MAC every time, so recreating the proxy (adding a service, upgrading, restarting) never moves it out from under your port-forward. If you upgraded from a version that didn't pin, wanfw keeps whatever address the running proxy already had. To choose the address yourself, set `"proxyIp": "192.168.1.245"` under `network.macvlan`.

Known constraint: two macvlan networks cannot share the same parent interface, subnet, *and* gateway. If you already run other macvlan infrastructure on this LAN (Docker returns `Address already in use` for the gateway), either reuse that interface through a VLAN sub-interface, or use bridge mode. `wanfwctl doctor` (§7) surfaces the real Docker daemon error here, not a silent failure.

**Hairpin caveat**: in macvlan mode, the Docker host itself cannot reach the macvlan proxy's IP directly (a Linux macvlan limitation, not a wanfw bug) -- other LAN devices can, so test from your phone or laptop. To reach it from the host anyway, add a shim interface (`wanfwctl doctor`'s `macvlan-hairpin-note` prints the exact commands for your interface).

## 6. Removing a service

Delete the service document in tier1. The orchestrator's next reconcile garbage-collects every labeled Docker object (container, per-service network, non-retained volumes) it created for that service -- nothing lingers, and nothing outside wanfw's own labels is ever touched (ADR-9).

## 7. `wanfwctl doctor`

Run this any time something seems off, and definitely right after `init`:

```sh
wanfwctl doctor
```

It checks, independently: the Docker socket is reachable, a framework document exists, the proxy container is up, (macvlan only) a real throwaway macvlan network can actually be created on your configured parent interface, your DNS `A` record for the domain matches your detected WAN IP, and which DNS provider is bound. Each line is `[pass]`, `[FAIL]`, `[warn]`, `[info]`, or `[skip]`; the command exits non-zero (`validationFailure`, code 4) if anything hard-failed.

## 8. Secrets

```sh
wanfwctl secret list                          # names + last-rotated timestamps only, never values
echo -n 'the-value' | wanfwctl secret set dns-namecheap/api-key
wanfwctl secret unset dns-namecheap/api-key
```

Values are **only ever** accepted via stdin, never as a CLI argument -- passing one on argv is a usage error, specifically because argv is visible in shell history and `ps` output. This is enforced, not just documented.

## 9. Approvals workflow reference

```sh
wanfwctl plan list --pending                   # everything awaiting approval
wanfwctl plan show <serviceId>                 # the exact human-rendered projection, plus any banners
wanfwctl plan approve --service <id>           # approve by service id
wanfwctl plan approve --hash <projectionHash>  # or by exact projection hash
wanfwctl plan revoke <projectionHash>          # parks the plan again on the next reconcile
wanfwctl config set strictApprovals all        # route *every* plan through approval, not just powerful ones
wanfwctl config set strictApprovals powerful   # back to the default
```

An approval is bound to the exact content of a plan (its projection hash), not just a service name: an env-var-only edit keeps the same hash and stays approved; an image bump, a new bind mount, or any other powerful-field change gets a new hash and re-asks.

## 10. Certificates

```sh
wanfwctl cert list                             # stored certs, generations, metadata
wanfwctl cert rollback <name>                  # roll back to the previous generation
```

Certificate issuance is centralized in the orchestrator/cert plugin (ADR-8) -- the proxy never runs ACME itself and never holds DNS credentials or the ACME account key, only the certs it needs to serve. A cert with fewer than 7 days left before expiry surfaces as a framework-wide "degraded" alarm, unmissable in the tier1 UI.

## 11. Plugin trust

```sh
wanfwctl plugin list                           # trusted plugins
wanfwctl plugin list --pending                  # staged bundles awaiting trust
wanfwctl plugin show <id>                       # manifest + granted capabilities
wanfwctl plugin trust <id>@<sha256> --yes       # trust a staged third-party bundle
wanfwctl plugin untrust <id> --yes              # revoke trust; future plans referencing it fail validation
```

Upload a third-party plugin bundle (a `.tar` of the plugin's files) via tier1's Plugins page; it's streamed to staging and hashed, never parsed beyond that hash until you explicitly trust it. Trusting shows you the full manifest and every capability it's requesting first -- see `docs/plugin-authoring.md` for what a manifest actually declares.

## 12. Key management and audit

```sh
wanfwctl key show                              # current signing public key (PEM)
wanfwctl key rotate                             # generate a new key, re-sign all live records
wanfwctl key import < new-key.pem               # replace key custody (PKCS8 PEM via stdin, never argv)
wanfwctl audit tail                             # print the audit log
wanfwctl audit tail --verify                    # recompute the hash chain and check checkpoint signatures
```

`audit tail --verify` exits with code 6 (`refused`) and a `TAMPER DETECTED` message on the first line where the chain doesn't verify -- run it after anything that makes you suspicious of the state store's integrity.

## 13. Update story

wanfw's images are built locally from this repository (there is no registry to `pull` from), so updating is a pull of the source plus a rebuild:

```sh
git pull
docker compose -f deploy/docker-compose.yml up -d --build
```

Base images are pinned by digest in the Dockerfiles (T6.3), so a rebuild only changes what this repository changed.

**Built-in plugins upgrade themselves.** Trust pins the exact bytes a plugin was trusted with (a copy in the `wanfw_bundles` volume), so new plugin code in a rebuilt image would otherwise never run. On every start, the orchestrator compares each built-in bundle in its own image with the one currently trusted, and re-trusts any that changed: old grants revoked, new ones from the new manifest, logged and audited (`plugin.trust` with `auto: true` and the capability diff). There's no manual re-trust step. It never touches a plugin you never trusted or explicitly untrusted, a plugin you trusted from your own upload, or test-only plugins like `dns-mock`. `wanfwctl doctor` warns if the orchestrator and pluginhost images disagree about a built-in (one rebuilt without the other).

## 14. Uninstalling wanfw

Per ADR-9, the orchestrator creates several Docker objects directly via the Docker API rather than declaring them in the compose file: the proxy container, the exposure network, and every per-service (`wanfw_svc_<id>`) network. `docker compose down` only ever sees what's in the compose file, so it structurally cannot remove these -- run alone, it always leaves networks (and containers, if the orchestrator itself is unhealthy) behind.

Tear wanfw down completely in two steps:

```sh
wanfwctl uninstall                             # removes every wanfw.managed object compose can't see
wanfwctl uninstall --remove-volumes --yes      # also destroys wanfw-managed data volumes (irreversible)
docker compose -f deploy/docker-compose.yml down       # removes the compose-declared containers
docker compose -f deploy/docker-compose.yml down -v    # ...and add -v to also wipe compose-declared volumes (state, certs, secrets)
```

`wanfwctl uninstall` always previews the plan (every container/network it will remove, and every volume too if `--remove-volumes` is passed) and asks for confirmation before touching anything; pass `--yes` to skip the prompt for scripted use. Volumes are opt-in only (`--remove-volumes`) since they hold real service data -- an operator who just wants to redeploy cleanly, not destroy data, should omit it.

Because `wanfwctl` only ever runs via `docker exec` into the still-live orchestrator container, run `wanfwctl uninstall` *before* `docker compose down` -- once the orchestrator container itself is gone, there's nothing left to exec into. If the orchestrator is crash-looping and `docker exec` won't work, `docker compose down -v` alone will still remove the compose-managed containers and volumes; the leftover Docker-API-direct networks (and orphaned volumes, if any) then have to be cleaned up by hand with `docker network rm`/`docker volume rm` using the `wanfw.managed=true` label as a guide (`docker network ls --filter label=wanfw.managed=true`, `docker volume ls --filter label=wanfw.managed=true`).

## 15. Exit codes

| Code | Name | Meaning |
|---|---|---|
| 0 | ok | command completed successfully |
| 1 | internalError | unexpected internal error |
| 2 | usage | invalid invocation (bad flags/arguments) |
| 3 | pendingApprovalExists | a matching pending approval already exists |
| 4 | validationFailure | document or input failed validation |
| 5 | notFound | the requested object does not exist |
| 6 | refused | trust/hash mismatch, capability violation, or audit tamper detected |
| 7 | daemonUnreachable | could not reach the orchestrator admin socket |

## 16. Further reading

- `docs/threat-model.md` -- what wanfw actually protects against, what it doesn't, and why.
- `docs/plugin-authoring.md` -- writing a third-party plugin (network provider, DNS provider, cert issuer, deploy driver).
