#!/usr/bin/env bash
# Installs wanfw on this host: checks prerequisites, builds and starts the
# stack, puts `wanfwctl` on the PATH, and runs the setup wizard.
#
#   ./deploy/install.sh [--no-link] [--no-init]
#
# Safe to re-run: it rebuilds, restarts, and skips the wizard once wanfw is
# configured (use `wanfwctl init` to change the setup later).
set -euo pipefail

cd "$(dirname "$0")"
DEPLOY_DIR="$(pwd)"
LINK=1
INIT=1
for arg in "$@"; do
  case "$arg" in
    --no-link) LINK=0 ;;
    --no-init) INIT=0 ;;
    -h | --help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n==> %s\n' "$1"; }
die() { printf 'error: %s\n' "$1" >&2; exit 1; }
warn() { printf 'warning: %s\n' "$1" >&2; }

step "Checking prerequisites"
command -v docker >/dev/null 2>&1 || die "Docker isn't installed. Install Docker Engine: https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || die "can't talk to Docker. Is it running, and are you root or in the 'docker' group?"
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing (the 'docker compose' plugin). Install docker-compose-plugin."
echo "  docker $(docker version --format '{{.Server.Version}}' 2>/dev/null), $(docker compose version --short 2>/dev/null | sed 's/^/compose /')"
if [ -r /proc/meminfo ]; then
  mem_mb=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  [ "$mem_mb" -ge 2000 ] || warn "only ${mem_mb} MB of RAM; building the images needs about 2 GB."
fi
docker_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
free_gb=$(df -Pk "$docker_root" 2>/dev/null | awk 'NR == 2 {print int($4 / 1048576)}' || echo "")
if [ -n "$free_gb" ] && [ "$free_gb" -lt 5 ]; then
  warn "only ${free_gb} GB free under $docker_root; the build needs about 5 GB."
fi

# This host's LAN IP lets wanfw print exact router instructions ("forward
# WAN:443 to 192.168.1.10:443") instead of a placeholder.
lan_ip=""
if command -v ip >/dev/null 2>&1; then
  iface="$(ip -4 route show default 2>/dev/null | awk 'NR == 1 {for (i = 1; i < NF; i++) if ($i == "dev") print $(i + 1)}')"
  [ -n "$iface" ] && lan_ip="$(ip -4 -o addr show dev "$iface" 2>/dev/null | awk 'NR == 1 {split($4, a, "/"); print a[1]}')"
fi
if [ -n "$lan_ip" ]; then
  echo "  this host's LAN IP: $lan_ip"
  # deploy/.env is read by docker compose; keep any other settings in it.
  { grep -v '^WANFW_HOST_LAN_IP=' "$DEPLOY_DIR/.env" 2>/dev/null || true; printf 'WANFW_HOST_LAN_IP=%s\n' "$lan_ip"; } >"$DEPLOY_DIR/.env.new"
  mv "$DEPLOY_DIR/.env.new" "$DEPLOY_DIR/.env"
fi

# The host's time zone name (e.g. America/Chicago), for image-update install
# windows; empty if it can't be told.
host_timezone() {
  local tz=""
  command -v timedatectl >/dev/null 2>&1 && tz="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  [ -z "$tz" ] && [ -f /etc/timezone ] && tz="$(head -n1 /etc/timezone)"
  [ -z "$tz" ] && [ -L /etc/localtime ] && tz="$(readlink /etc/localtime | sed 's#.*zoneinfo/##')"
  printf '%s\n' "$tz"
}

# Records the host time zone in deploy/.env (read by docker compose), unless one is already set there.
remember_timezone() {
  local tz
  tz="$(host_timezone)"
  [ -n "$tz" ] || return 0
  grep -q '^WANFW_TZ=' "$DEPLOY_DIR/.env" 2>/dev/null && return 0
  printf 'WANFW_TZ=%s\n' "$tz" >>"$DEPLOY_DIR/.env"
}
remember_timezone
tz_set="$(grep '^WANFW_TZ=' "$DEPLOY_DIR/.env" 2>/dev/null | cut -d= -f2- || true)"
[ -n "$tz_set" ] && echo "  time zone (for update windows): $tz_set"

step "Building and starting wanfw (the first build takes a few minutes)"
docker compose -f docker-compose.yml up -d --build

step "Waiting for the orchestrator"
ready=0
for _ in $(seq 1 60); do
  if docker exec -i wanfw-orchestrator wanfwctl-inner status --json >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || die "the orchestrator didn't come up within 2 minutes. Check: docker logs wanfw-orchestrator"
echo "  up"

WANFWCTL="$DEPLOY_DIR/wanfwctl"
if [ "$LINK" = 1 ]; then
  step "Installing the wanfwctl command"
  target=/usr/local/bin/wanfwctl
  if [ -L "$target" ] && [ "$(readlink "$target")" = "$DEPLOY_DIR/wanfwctl" ]; then
    echo "  $target already points here"
    WANFWCTL=wanfwctl
  elif [ -w "$(dirname "$target")" ] && { [ ! -e "$target" ] || [ -L "$target" ]; }; then
    ln -sf "$DEPLOY_DIR/wanfwctl" "$target" && WANFWCTL=wanfwctl && echo "  linked $target"
  elif command -v sudo >/dev/null 2>&1 && [ -t 0 ]; then
    if sudo ln -sf "$DEPLOY_DIR/wanfwctl" "$target"; then WANFWCTL=wanfwctl; echo "  linked $target"; fi
  else
    echo "  couldn't write $target; use $DEPLOY_DIR/wanfwctl (or re-run with sudo)"
  fi
fi

phase="$(docker exec -i wanfw-orchestrator wanfwctl-inner status --json 2>/dev/null | sed -n 's/.*"phase": *"\([a-z-]*\)".*/\1/p' | head -n1)"
if [ "$phase" != "pending-init" ]; then
  step "wanfw is already set up"
  "$DEPLOY_DIR/wanfwctl" status || true
  echo
  echo "To change the setup: $WANFWCTL init"
  exit 0
fi

if [ "$INIT" = 0 ] || [ ! -t 0 ]; then
  step "Next: run the setup wizard"
  echo "  $WANFWCTL init"
  exit 0
fi

step "Setup wizard"
exec "$DEPLOY_DIR/wanfwctl" init
