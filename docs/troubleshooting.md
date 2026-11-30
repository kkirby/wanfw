# Troubleshooting

Start here every time:

```sh
wanfwctl status      # framework phase, last reconcile, the proxy's address, what's wrong
wanfwctl doctor      # checks the whole chain; every failure says what to do
```

Then narrow down:

```sh
wanfwctl services             # which service, and its problem
wanfwctl service show <id>    # container state, exit code, cert, last error
wanfwctl logs <id>            # the service's own logs (`wanfwctl logs proxy` for Caddy)
wanfwctl cert list            # certificates and renewal errors
docker logs wanfw-orchestrator --since 10m    # reconcile, certificates, Docker calls (structured JSON)
docker logs wanfw-pluginhost --since 10m      # plugin processes
```

The web UI shows the same things: the Overview, then a service's **Status**, **Activity** and **Logs** tabs.

---

## The wizard's Namecheap check failed

The message is Namecheap's own. The usual causes:

- **"add this host's WAN IP to the Namecheap API allowlist"**: Namecheap only accepts API calls from allowlisted IPs. Add your WAN IP under Profile → Tools → API Access → Whitelisted IPs, wait a minute, then choose `r` to retry. `wanfwctl doctor` shows the IP under `wan-ip-detect`. If your ISP changes your IP, you'll need to update the allowlist each time.
- **"API Key is invalid or API access has not been enabled"**: API access isn't turned on for the account, or the key is wrong. Re-enter it.
- **"Domain name not found"**: the domain isn't in this Namecheap account, or the username is wrong (for reseller/sub-accounts, the username is the account that owns the domain).

Once it's fixed after setup, `wanfwctl doctor`'s `dns-provider` check runs the same read-only test.

## A service has no trusted certificate

The service is `degraded` with "no trusted certificate yet", and browsers warn about the certificate.

1. **Give it a few minutes.** Certificates are issued one at a time, at least two minutes apart, and each one waits for DNS propagation. With several new services, the last one can take a while.
2. **Is a certificate issuer configured?** If `wanfwctl status` says "no cert issuer is bound", setup didn't finish. Re-run `wanfwctl init`.
3. **Look at the error:** `wanfwctl cert list` shows `FAILING xN: <reason>` for that certificate (`svc-<id>`, or `wildcard.<domain>` in wildcard mode).
   - **A Namecheap error** (allowlist, invalid key): see above. After fixing it, run `wanfwctl cert renew <name>` to retry now instead of waiting for the backoff (1h, 4h, 12h, then daily).
   - **"DNS propagation timed out"**: the TXT record didn't become visible in time. That's usually transient. If it keeps happening, check that the domain really uses Namecheap's nameservers (`dig NS example.com`).
   - **"rateLimited"**: Let's Encrypt's limit (50 new certificates per domain per week). Wait, or switch to wildcard mode (`wanfwctl config set certs.mode wildcard`).
   - **The hostname isn't under your domain**: wanfw can only get certificates for names under the domain you configured. Fix the hostname.
4. **"certificate issuance paused: 3 certificates are failing"**: wanfw stopped issuing so one broken setting doesn't turn into dozens of failed orders. Fix the cause shown, then `wanfwctl cert renew <name>`.

## A service is in `error`

`wanfwctl service show <id>` gives the reason:

- **"container exited with code N"** or **"restarting"**: the app itself is failing. `wanfwctl logs <id>` shows why. Usually it's a missing environment variable, a permissions problem on a mount, or a wrong command.
- **"bind source path does not exist: /srv/media"**: create that directory on the host, or fix the mount in the service's Settings tab.
- **"pull access denied"** / **"manifest unknown"**: the image name or tag is wrong, or it's a private image.
- **"port is already allocated"**: a published container port clashes with something else on the host.
- **a hostname problem** ("not a valid hostname", "already used by service X"): fix it in Settings.

A failing service keeps its previous container and route, if it had one, and never blocks other services. Fix it and save; it's retried on the next reconcile, within a minute.

## A service is stuck in `pending-approval`

It asks for host access (bind mount, device, host networking, capabilities, published ports, privileged mode), and that needs your sign-off on the host:

```sh
wanfwctl approve <id>
```

If you approved it and it's waiting again, you changed something the approval covers (image, mounts, devices...). Approvals are for exact content. Approve again.

## The site doesn't load from outside

Work outwards from the proxy:

1. **Is the service live?** Check `wanfwctl services`. If it isn't, see above.
2. **Does DNS point at you?** `dig +short jellyfin.example.com` should return your WAN IP. `wanfwctl doctor`'s `dns-record-match` compares them. Fix: an A record `*.example.com` → your WAN IP (or one per hostname).
3. **Is the port forwarded to the right place?** `wanfwctl status` prints the exact forward lines:
   - Bridge mode: WAN 443/80 → this host's LAN IP.
   - Macvlan mode: WAN 443/80 → the proxy's own address, not the host's.
4. **Is your ISP blocking 443/80?** Some residential ISPs do, and some use CGNAT (your router's WAN address isn't your public IP). If your router's WAN IP differs from `wanfwctl doctor`'s detected WAN IP, you're behind CGNAT and port forwarding can't work. Use a VPS tunnel or ask the ISP for a public IP.
5. **Test from outside your network**, e.g. a phone on mobile data. Testing from inside depends on hairpin NAT (next section).

## It works from outside but not from inside my LAN

Your router has to send traffic for your own WAN IP back inside (NAT hairpinning or loopback), and not all do. Fix it with local DNS: point `*.example.com` at the host's LAN IP (bridge) or the proxy's address (macvlan) in Pi-hole, AdGuard, or your router's DNS settings.

## Macvlan: the host can't reach the proxy

That's expected: Linux won't let a host talk to its own macvlan children. Other devices on the LAN can. If the host needs access, `wanfwctl doctor`'s `macvlan-hairpin-note` prints the commands for a shim interface.

## Macvlan: "Address already in use" when creating the network

Another macvlan network already uses that parent interface with the same subnet and gateway. Docker allows only one. Reuse it through a VLAN sub-interface, or use bridge mode. `wanfwctl doctor` shows the exact Docker error.

## Macvlan: the proxy's address changed

It shouldn't: the address and MAC are pinned. `wanfwctl status` shows "(pinned)". If Docker reports a different address than planned, status prints a `problem:` line ("the proxy is at X, but wanfw planned Y"), and the next reconcile re-pins it. If the network itself was changed outside wanfw, `wanfwctl doctor`'s `exposure` check says what differs. To set the address explicitly, see `network.macvlan.proxyIp` in the [operator guide](operator-guide.md#finding-the-proxys-address).

## A service was rolled back after an update

`wanfwctl updates`, or the service's Status tab, shows the reason, e.g. "the new version keeps restarting". The previous version is running again, and that version won't be installed automatically. When the publisher ships a fix, it's offered as normal.

- To see what was wrong, run `wanfwctl update <service>` to reinstall the skipped version on purpose. Then check `wanfwctl logs <service>` while it runs. It's still watched, and rolled back again if it fails.
- If the new version needs a config change (a new environment variable, a moved data path), make it in Settings first, then run `wanfwctl update <service>`.

## Update checks fail

`wanfwctl updates` shows "check failed: ...", retried within the hour.

- **"toomanyrequests"**: Docker Hub's anonymous rate limit. Checks run one at a time, so this usually means something else on the host pulls a lot. Check less often (`wanfwctl config set updates.check 6h`), or log the host's Docker into Docker Hub.
- **"denied" / "not found"**: the image is private or was renamed. wanfw has no registry credentials, so private images can't be checked. Set that service's updates to `off`.
  On Docker's containerd image store (the default on new Docker 29 installs) this doesn't show as an error: wanfw can't tell a private image from one built on the host, so it treats it as built on the host and only watches for rebuilds and pulls. `wanfwctl update check <service>` asks the registry again.
- **The host has no internet access**: checks go through Docker on the host, so the host needs to reach the registry.

## I switched a service to auto and now it's waiting for approval

That's expected for a service with host access (bind mounts, devices, ...): automatic updates are part of what you approve. It keeps running as it is. Run `wanfwctl approve <service>` to allow it.

## I rebuilt an image and the service didn't change

Services run the exact image they were deployed with. With updates set to `notify` (the default), a rebuild shows as "rebuilt image available". Install it with `wanfwctl update <service>`, or set the service's updates to `auto` so rebuilds install on their own within a minute. With updates `off`, nothing is checked, but `wanfwctl update <service>` still works.

## I changed something and nothing happened

- **Check when the last reconcile ran.** `wanfwctl status` shows "last reconcile Ns ago". Reconciles run on every change and at least every minute. If the last one is old, `wanfwctl doctor`'s `reconcile` check warns. Look at `docker logs wanfw-orchestrator`.
- **Force one:** `wanfwctl reconcile`.
- **A service change that needs approval** waits in `pending-approval`.
- **Is the framework in `error`?** A framework-wide failure (proxy config won't render, the network plugin failed) stops all changes until it's fixed. The error says which stage and plugin.

## `error: orchestrator admin socket unreachable` (exit code 7)

The orchestrator isn't running, or is restarting:

```sh
docker ps -a --filter name=wanfw-
docker logs wanfw-orchestrator --tail 50
docker compose -f deploy/docker-compose.yml up -d
```

## The web UI says "orchestrator unreachable"

Same cause as above: tier1 talks to the orchestrator's read-only status socket. Pages update on their own once it's back.

## I lost the setup token, or forgot the admin password

**Setup token:** run `wanfwctl init` again and press Enter through every prompt to keep your settings. It prints a new token, valid for 24 hours.

**Admin password:** the token only works while no admin exists, so reset the web UI's account store first. This also logs out every session:

```sh
docker compose -f deploy/docker-compose.yml stop tier1
docker run --rm -v wanfw_wanfw_tier1state:/d busybox sh -c 'rm -f /d/tier1.sqlite3*'
docker compose -f deploy/docker-compose.yml start tier1
wanfwctl init        # Enter through the prompts; use the new token at /setup
```

## `wanfwctl doctor` says built-ins are inconsistent

The orchestrator and pluginhost images were built from different checkouts (one was rebuilt without the other). Run `wanfwctl upgrade --no-pull`, which rebuilds both.

## Reporting a bug

Include `wanfwctl status --json`, `wanfwctl doctor`, `wanfwctl services --json`, `wanfwctl updates --json`, and the last few minutes of `docker logs wanfw-orchestrator`. Secrets never appear in any of them.
