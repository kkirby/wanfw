# wanfw operator guide

This takes a Linux host with Docker from nothing to `https://jellyfin.example.com`, then covers day-to-day operation. Sections 1–4 are the path to a working setup; the rest is reference.

## 1. What you need

- **A Linux host with Docker Engine and Compose v2** (`docker compose version` works). Plan for about 2 GB RAM and 5 GB disk to build the images. At rest the stack itself uses roughly 150 MB of RAM.
- **A domain on Namecheap.** wanfw manages DNS-01 challenge records through the Namecheap API. That's the only DNS provider for now.
- **Namecheap API access**, enabled under Profile → Tools → API Access, with **this host's public IP on the API allowlist**. The setup wizard checks this, but it's the most common first stumble.
- **A router you can configure** to forward ports 443 and 80 to this host (bridge mode) or to the proxy's own LAN address (macvlan mode, §5).

## 2. Install

```sh
git clone <this repo> wanfw && cd wanfw
./deploy/install.sh
```

The installer:

1. Checks Docker, daemon access, Compose v2, RAM and disk, and tells you the fix for anything missing.
2. Records this host's LAN IP in `deploy/.env`, so wanfw can print exact router instructions.
3. Builds and starts three containers:
   - `wanfw-tier1`: the web UI, port 8443.
   - `wanfw-orchestrator`: the only one with the Docker socket.
   - `wanfw-pluginhost`: runs plugins.
4. Links `wanfwctl` into `/usr/local/bin`, using sudo if needed. Pass `--no-link` to skip; `./deploy/wanfwctl` always works.
5. Runs the setup wizard if wanfw isn't set up yet.

It's safe to re-run. On a configured system it rebuilds, restarts and shows status.

`wanfwctl` on the host is a small wrapper around `docker exec` into the orchestrator. Anyone who can run it already has Docker access, which is the intended bar.

## 3. The setup wizard

`install.sh` starts it for you; run it again any time with `wanfwctl init`. It asks for:

1. **Domain and ACME email.** For example `example.com`. Services get hostnames under it (`jellyfin.example.com`).
2. **Certificate mode** (§6). Per-service is the default; wildcard is one `*.example.com` certificate.
3. **Namecheap credentials.**
   - **API user:** the account with API access.
   - **Username:** almost always the same as the API user.
   - **API key.**

   On a terminal, what you type isn't echoed. Right after storing the credentials, the wizard calls Namecheap read-only to prove they work, that this host's IP is allowlisted, and that the domain is in the account. If that fails you see the real reason and can re-enter the credentials, continue anyway, or quit before anything else is written.
4. **Networking**: bridge or macvlan (§5). The wizard shows the interface, gateway and LAN subnet it detected on this host and uses them as defaults. Choosing macvlan test-creates a real macvlan network on that interface before going further.

A review step lists everything. Press Enter to apply, `1`/`2`/`3` to redo a section, or `q` to quit. Re-running `init` later prefills your current answers. Stored credentials can't be shown again, so for those, Enter keeps the current value.

When the wizard finishes, it waits for the first reconcile and prints the next steps with real values:

```
--- Next steps ---
1. Point DNS: *.example.com A 203.0.113.7
2. Forward on your router: WAN:443 -> 192.168.1.10:443, WAN:80 -> 192.168.1.10:80
3. Open http://192.168.1.10:8443/setup and enter setup token: 3f9c...
   (valid for 24h; re-run `wanfwctl init` to issue a new one)
```

If the wildcard DNS record already points at your WAN IP, step 1 says so instead. Do all three, then set the web UI's admin password at `/setup`. The same instructions stay available in the UI under **Setup instructions**.

## 4. Your first service: Jellyfin

In the web UI (`http://<host>:8443`), go to **Services → Add service → Jellyfin**. The template fills in:

- image `jellyfin/jellyfin:latest`, container port `8096`, hostname `jellyfin.example.com`;
- named volumes for `/config` and `/cache`. These are wanfw-managed, and kept unless you delete the service with its volumes;
- a read-only bind mount of `/srv/media` at `/media`. **Change `/srv/media` to wherever your media actually is on the host.**

For hardware transcoding, add `/dev/dri` under **Devices**. Then **Add service**.

A service that only needs an image, a port and named volumes goes live in about a minute with no further steps. Jellyfin asks for a bind mount, which is host access, so it waits for your approval. The service page shows a banner with what it's asking for and the command to run on the host:

```sh
wanfwctl approve jellyfin
```

```
Service:      jellyfin
It asks for:  image: jellyfin/jellyfin:latest; bind mount /srv/media read-only at /media

Approve exactly this for jellyfin? [y/N] y
Approved. jellyfin will start within a few seconds -- watch it with `wanfwctl status`.
```

The approval covers exactly what was shown. Change the image, a mount or a device later and it asks again. Change an environment variable and it doesn't. Approvals are CLI-only on purpose: the web UI can't approve anything.

Then watch it come up:

```sh
wanfwctl services
```

```
SERVICE   PHASE  HOSTNAME              CONTAINER  CERT          PROBLEM
jellyfin  live   jellyfin.example.com  running    svc-jellyfin
```

At first the PHASE column reads `degraded` with "no trusted certificate yet". That's expected: the certificate is issued in the background, usually within a few minutes. Until then the proxy serves a certificate from its own internal CA, so browsers warn. If it's still missing after 10 minutes, see [troubleshooting](troubleshooting.md#a-service-has-no-trusted-certificate).

**What the phases mean**

| Phase | Meaning |
|---|---|
| `live` | Container running (and healthy, if it has a healthcheck), served with a trusted certificate |
| `degraded` | Running, but something's off: no trusted certificate yet, or the container's healthcheck is failing |
| `pending-approval` | Waiting for `wanfwctl approve` |
| `error` | Not running, with the reason: the container exited or is restarting, the image can't be pulled, a bind path doesn't exist, the configuration is invalid... |

One broken service never holds up the others. Each service is reconciled on its own, and a failing one keeps its previous container and route.

## 5. Networking: bridge or macvlan

**Bridge** (the default) publishes ports 443 and 80 on the host itself. Forward your router's WAN 443/80 to the host's LAN IP. It works everywhere Docker does.

**Macvlan** gives the proxy its own address on your LAN, as if it were a separate machine. Use it when the host's ports 443/80 are taken, or you want the proxy on its own IP. You need:

- **the host's LAN interface.** The wizard detects it; it's `dev` on the default-route line of `ip route`. On a VLAN, use the sub-interface (e.g. `eth0.50`).
- **a reserved address range** outside your router's DHCP pool. For example, `192.168.1.240/29` gives six usable addresses. The proxy uses one.
- **the LAN gateway.** This is detected too.

The wizard also records your LAN's real size (e.g. `10.0.0.0/20`), so non-/24 networks work.

### Finding the proxy's address

`wanfwctl status` prints it with the exact forward lines:

```
Proxy exposure: network-macvlan (macvlan on eth0)
  proxy container: running
  proxy address:   192.168.1.240 (pinned)  MAC 02:42:c0:a8:01:f0
  forward on your router:
    WAN:443 -> 192.168.1.240:443
    WAN:80 -> 192.168.1.240:80
```

The Overview page and `wanfwctl doctor` show the same thing. The address and MAC are **pinned**: wanfw always recreates the proxy at exactly that IP and MAC, so adding services, upgrading or restarting never breaks your port-forward. To choose the address yourself, set `network.macvlan.proxyIp` in the framework document:

```sh
wanfwctl framework show > fw.json
# edit: "network": { "macvlan": { ..., "proxyIp": "192.168.1.245" } }
wanfwctl framework set < fw.json
```

**The host can't reach a macvlan address.** That's a Linux macvlan limitation, not a wanfw bug. Test from your phone or laptop. `wanfwctl doctor` prints the commands for a shim interface if you need host access.

**Inside your LAN**, `https://jellyfin.example.com` resolves to your WAN IP. Whether that works from inside depends on your router supporting NAT hairpinning (most do). If it doesn't, add a local DNS override (Pi-hole, your router's DNS) pointing `*.example.com` at the host (bridge) or the proxy address (macvlan).

## 6. Certificates

Certificates come from Let's Encrypt over DNS-01. The cert plugin briefly adds a TXT record at Namecheap and removes it afterwards. wanfw only ever changes that one record, and refuses to write if anything else in your zone would change. Issuance runs in the background: one certificate at a time, at least two minutes apart. Renewal starts 30 days before expiry.

**Per-service** (the default): each service gets its own certificate (`svc-jellyfin`).

| Pros | Cons |
|---|---|
| A problem with one certificate affects only that service | Every hostname is published in public Certificate Transparency logs |
| Keys aren't shared between services | Let's Encrypt rate-limits new certificates (50 per week per domain), so more than ~40 services is a lot |

**Wildcard**: one `*.example.com` certificate covers every `name.example.com`. Adding a service needs no new certificate, and hostnames stay out of the CT logs. The trade-off is that one key is valid for every subdomain. The bare domain and deeper names (`a.b.example.com`) still get their own certificates, since a wildcard can't cover them.

Switch at any time:

```sh
wanfwctl config set certs.mode wildcard     # or per-service
```

Switching never leaves a service without a certificate. The old certificates keep serving until their replacements are issued. A certificate nothing uses any more stops being renewed and is deleted after 7 days.

```sh
wanfwctl cert list            # stored certificates: names, expiry, renewal status (ok / FAILING with the error / unused)
wanfwctl cert renew <name>    # retry now after fixing a failure (never re-issues a healthy cert early)
wanfwctl cert rollback <name> # go back to the previous generation
```

If three different certificates are failing at the same time, issuance pauses and the framework reports why. That's usually a DNS-provider problem; one broken API key shouldn't turn into dozens of failed ACME orders. Fix the cause, then `wanfwctl cert renew <name>`.

## 7. Approvals

Anything that touches the host waits for approval:

- bind mounts and devices;
- host networking and extra Linux capabilities;
- published container ports, and privileged mode.

The web UI marks those fields "needs approval" and shows the command to run. Look out for anything that's equivalent to root on the host:

- the Docker socket;
- `privileged`;
- `/dev/mem`, or a raw disk device;
- host networking plus `NET_ADMIN`.

These get a banner first. They're still approvable, but never by accident.

```sh
wanfwctl approve                   # pick from everything that's waiting
wanfwctl approve <service>         # that one
wanfwctl approve <service> --yes   # scripted: no prompt (still prints what it approves)
wanfwctl plan list --pending       # list without approving
wanfwctl plan revoke <hash>        # take an approval back; the service stops at the next reconcile
wanfwctl config set strictApprovals all       # require approval for every service, not just powerful ones
```

## 8. Keeping images up to date

Each service runs one exact image: the one its tag pointed at when it was deployed or last updated. It only changes version when wanfw updates it. Running `docker pull` or rebuilding an image doesn't change what a running service uses. To keep each service's image (and the one before it, for rollback) from being cleaned up, wanfw names them `wanfw-pin/<service>:current` and `wanfw-pin/<service>:previous`; you'll see these in `docker images`.

Each service has an update setting (Settings tab → **Image updates**):

| Setting | Choices | Default |
|---|---|---|
| When a new version comes out | `notify`: show it and wait for you. `auto`: install it, roll back if it fails. `off`: never check. | notify |
| How often to check | hourly, every 6 hours, daily, weekly | daily |
| Install window (auto only) | e.g. `03:00-05:00`, in the host's time zone; can cross midnight | any time |

Anything a service leaves empty comes from the framework-wide defaults:

```sh
wanfwctl config set updates.mode notify       # off | notify | auto
wanfwctl config set updates.check daily       # hourly | 6h | daily | weekly
wanfwctl config set updates.window 03:00-05:00   # or: none
```

**How checking works.**
- Once per check interval, wanfw asks the image's registry which version its tag points at now. Docker makes the request, and nothing is downloaded.
- Checks run one service at a time, spread over a few minutes.
- A failed check is shown and retried within the hour.
- Images you build on this machine have no registry to ask, so wanfw watches them for rebuilds every minute instead. With `auto`, rebuilding the image is all it takes to update the service. (On Docker's containerd image store, wanfw recognizes a local build when its first check finds that no registry has it.)

**How installing works.**
1. wanfw downloads the new image.
2. It recreates the container from the new image.
3. It watches the container for 10 minutes.

If in those 10 minutes the new version restarts, exits, turns unhealthy, or never comes up, wanfw puts the previous image back. It then skips that version, so it isn't installed again automatically. The next newer version is offered as normal. `auto` installs one service per minute at most, so several updates never land at once.

```sh
wanfwctl updates                    # every service: setting, last check, what's waiting
wanfwctl update <service>           # check and install now
wanfwctl update check [service]     # ask the registry now (all services if none given)
wanfwctl update rollback <service>  # back to the previous image; skips the current one
```

The web UI shows the same thing: the Overview counts and badges services with updates waiting, and each service's Status tab has an **Image updates** card with **Check now** and **Update now**. Update now installs only an update the checker has already found. It can't install a version that was rolled back, or a different image. To reinstall a skipped version on purpose, run `wanfwctl update <service>`.

**Services that need approval.** For a service with host access (bind mounts, devices, ...), switching to `auto` changes what you approve. From then on, new versions from the image's publisher run with that access without anyone looking first. So turning on `auto` for such a service parks it until you run `wanfwctl approve <service>`, which says "updates install automatically". It keeps running as it is meanwhile. Installing updates after that needs no new approval, because the image name is the same. Existing approvals aren't affected unless you turn `auto` on.

**Disk space.** After a good update, the previous image is kept 7 days for a quick rollback, then removed. wanfw only removes images it replaced, and only once nothing uses them. Rolling back after that downloads the old version again by its digest.

**What isn't covered.**
- wanfw itself and the proxy's Caddy image update with `wanfwctl upgrade`.
- Private registries aren't supported: wanfw has no registry credentials.
- Updates stay within one tag: `jellyfin:10.9` never becomes `10.10`. Change the image in the service's settings for that.

## 9. Everyday commands

```sh
wanfwctl status                # framework health, last reconcile, proxy address, forward lines, problems
wanfwctl services              # all services, one line each
wanfwctl service show <id>     # one service: container, image, cert, last error, updates
wanfwctl updates               # image updates: what's waiting, last checks, rollbacks
wanfwctl logs <id>             # container logs (--tail N); `wanfwctl logs proxy` for the proxy
wanfwctl reconcile             # reconcile now instead of waiting (it runs on every change and every 60s)
wanfwctl doctor                # check everything
```

Every listing command takes `--json`. The web UI shows the same information live: the Overview, then each service's Status, Activity and Logs tabs.

`wanfwctl doctor` checks, each with a pass, warn or fail and the fix:
- the Docker socket and the pluginhost connection;
- built-in plugin consistency;
- reconcile freshness and its last error;
- per-service problems;
- certificates;
- the proxy container and exposure network (driver, pinned address);
- macvlan feasibility, your WAN IP against the DNS record;
- a live, read-only check of the DNS-provider credentials.

It exits non-zero (code 4) if anything failed.

## 10. Secrets

DNS credentials live in the orchestrator's secrets store, never in files the web UI can read.

```sh
wanfwctl secret list                                        # names and last-rotated times, never values
printf %s 'new-key' | wanfwctl secret set dns-namecheap/api-key
```

Values are only accepted on stdin. Passing one as an argument is refused, because arguments show up in shell history and `ps`.

## 11. Upgrading

```sh
wanfwctl upgrade              # git pull --ff-only, rebuild, restart, show status
wanfwctl upgrade --no-pull    # rebuild what's checked out
```

Services keep running. The proxy is only recreated if its own configuration changed, and it keeps its address. **Built-in plugins upgrade themselves**: on start, the orchestrator compares each built-in in its image with the trusted copy and re-trusts any that changed. Old grants are revoked, the new manifest's grants are applied, and it's all audited, with no manual step. This never applies to plugins you uploaded yourself, plugins you untrusted, or test-only plugins.

## 12. Backup and restore

Everything lives in Docker volumes (compose prefixes them with `wanfw_`):

| Volume | Holds | Back up? |
|---|---|---|
| `wanfw_wanfw_state` | trust records, grants, approvals, the framework document, IP allocations, the audit signing key | **yes** |
| `wanfw_wanfw_secrets` | DNS credentials, the ACME account key | **yes** (sensitive) |
| `wanfw_wanfw_desired` | service definitions | **yes** |
| `wanfw_wanfw_certs` | issued certificates | yes (saves re-issuing) |
| `wanfw_wanfw_bundles` | trusted plugin bundles | yes |
| `wanfw_wanfw_tier1state` | web UI admin account and sessions | yes |
| `wanfw_wanfw_status`, `_proxycfg`, `_staging`, `_rpc_*` | regenerated on every reconcile | no |
| `wanfw_<service>_<name>` | **your services' data** (e.g. Jellyfin's config) | **yes** |

To back up with the stack stopped (consistent SQLite):

```sh
docker compose -f deploy/docker-compose.yml stop
for v in state secrets desired certs bundles tier1state; do
  docker run --rm -v wanfw_wanfw_$v:/v -v "$PWD/backup":/b busybox tar czf /b/$v.tgz -C /v .
done
docker compose -f deploy/docker-compose.yml start
```

To restore, extract each archive into a fresh volume of the same name before `install.sh`. For example: `docker run --rm -v wanfw_wanfw_state:/v -v "$PWD/backup":/b busybox tar xzf /b/state.tgz -C /v`. Back up service data volumes the same way, ideally with that service stopped.

## 13. Removing things

**A service:** delete it from its page in the web UI. Its container and network are removed at the next reconcile. Its named volumes are kept unless you tick "Also delete named volumes". wanfw only ever removes objects carrying its own labels.

**wanfw itself:**

```sh
wanfwctl uninstall                          # the proxy, networks and service containers wanfw created
wanfwctl uninstall --remove-volumes --yes   # ...and service data volumes (irreversible)
docker compose -f deploy/docker-compose.yml down -v   # the three framework containers and their volumes
sudo rm /usr/local/bin/wanfwctl
```

Run `wanfwctl uninstall` first. It works through the orchestrator, and `docker compose down` can't see what the orchestrator created. If the orchestrator is broken, clean up by label instead: `docker ps -a --filter label=wanfw.managed=true`, and the same for `network ls` and `volume ls`.

## 14. Exit codes

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | internal error |
| 2 | usage: bad arguments, or a confirmation you didn't give (`--yes`) |
| 3 | a matching pending approval already exists |
| 4 | validation failed (including `doctor` with a failing check) |
| 5 | not found |
| 6 | refused: hash mismatch, capability violation, audit tampering detected |
| 7 | can't reach the orchestrator |

## 15. Other commands

```sh
wanfwctl plugin list | show <id>            # trusted plugins and their grants
wanfwctl plugin trust <id>@<sha256> --yes   # trust an uploaded third-party bundle (upload in the UI's Plugins page)
wanfwctl plugin untrust <id> --yes
wanfwctl audit tail [--verify]              # the audit log; --verify checks the hash chain and signatures
wanfwctl key show | rotate | import         # the audit-log signing key
```

See [plugin-authoring.md](plugin-authoring.md) for writing plugins and [threat-model.md](threat-model.md) for what all of this protects against.
