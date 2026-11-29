# wanfw

Put your self-hosted Docker services (Jellyfin, Kavita, Plex, anything with a web port) on the internet at `https://<name>.<your-domain>`, with real Let's Encrypt certificates, from a web UI, without giving the internet-facing side of your setup your Docker socket.

- **Add a service in the web UI.** Start from a template or any image, pick a hostname, and save. It's live in about a minute.
- **Certificates handle themselves.** Issued and renewed over DNS-01. Each service gets its own certificate, or you can use one wildcard. Your choice.
- **Nothing gets host access silently.** A bind mount, a device, host networking or extra capabilities wait until you run `wanfwctl approve` on the host. It shows exactly what's being granted, and root-equivalent requests get a banner first.
- **It tells you what's wrong.** Every service shows its container state, certificate and actual error. `wanfwctl doctor` checks the whole chain.

## Quickstart

On a Linux host with Docker and Compose v2, a domain on Namecheap, and [Namecheap API access](https://ap.www.namecheap.com/settings/tools/apiaccess/) enabled for this host's IP:

```sh
git clone <this repo> wanfw && cd wanfw
./deploy/install.sh
```

The installer checks prerequisites, builds and starts the stack, and puts `wanfwctl` on your PATH. Then it runs the setup wizard, which asks for:
- your domain;
- your Namecheap credentials, checked on the spot;
- the certificate mode;
- bridge or macvlan networking, with your host's network detected for you.

At the end it prints exactly what to do next:

```
1. Point DNS: *.example.com A 203.0.113.7
2. Forward on your router: WAN:443 -> 192.168.1.10:443, WAN:80 -> 192.168.1.10:80
3. Open http://192.168.1.10:8443/setup and enter setup token: ...
```

Do those three things, then add your first service in the web UI. **[docs/operator-guide.md](docs/operator-guide.md)** walks through all of it, with Jellyfin as the example.

## Day to day

```sh
wanfwctl status            # is everything up? what's the proxy's address? what's wrong?
wanfwctl services          # one line per service: phase, hostname, container, cert, problem
wanfwctl approve           # review and approve a service that's waiting for host access
wanfwctl updates           # which services have a newer image; `wanfwctl update <service>` installs it
wanfwctl logs <service>    # a service's container logs (`logs proxy` for the proxy)
wanfwctl doctor            # check everything, with the fix for each failure
wanfwctl upgrade           # pull, rebuild, restart; built-in plugins re-trust themselves
```

When something's off, start with [docs/troubleshooting.md](docs/troubleshooting.md).

## How it's put together

Three containers with deliberately narrow trust:

- **tier1**: the web UI, on your LAN at port 8443. It can *propose* changes (write a service definition) but can't make anything happen on its own: no Docker socket, no admin socket, no plugin execution.
- **orchestrator**: the only container with the Docker socket, and it has no network. It reconciles what's desired against what's running, and checks every plan against what each plugin was actually granted before touching Docker.
- **pluginhost**: runs the plugins (deploy, networking, proxy config, DNS, certificates) as sandboxed child processes. Plugins return plans; they never call Docker.

[docs/architecture.md](docs/architecture.md) explains how a change flows through the system, and [docs/threat-model.md](docs/threat-model.md) covers what that protects against and what it doesn't.

## Documentation

| | |
|---|---|
| [Operator guide](docs/operator-guide.md) | Install, first service, approvals, networking, certificates, upgrade, backup, uninstall |
| [Troubleshooting](docs/troubleshooting.md) | By symptom: what to run and what it means |
| [Architecture](docs/architecture.md) | The containers, the reconcile pipeline, where state lives |
| [Threat model](docs/threat-model.md) | Guarantees, residual risks, and deliberate concessions |
| [Plugin authoring](docs/plugin-authoring.md) | Writing a third-party plugin |
| [Staging LE runbook](docs/staging-le-runbook.md) | Testing against Let's Encrypt staging before production |

`docs/internal/` holds the original design spec, the build plan and the build log. They're useful for archaeology, but they don't describe the current behavior.

## Development

```sh
pnpm install
pnpm -r build && pnpm -r typecheck && pnpm -r test
bash test/integration/run.sh                # container isolation, live Docker
bash test/integration/m1-plugin-runtime.sh  # plugin trust, grants, timeouts
bash test/integration/macvlan.sh            # macvlan pinning, adoption, fault isolation
bash test/integration/pebble-e2e.sh         # real ACME DNS-01 against Pebble, both cert modes
```

The integration suites bring up the real compose stack, exercise it and tear it down. They only need a Docker daemon.

## License

Public domain. See `LICENSE` (Unlicense).
