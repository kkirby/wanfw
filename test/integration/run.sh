#!/usr/bin/env bash
# Integration harness (T1.5): spec §12.5 negative assertions. Brings up the
# compose stack, runs assertion scripts inside each container via
# `docker exec`, tears down. Any failure aborts with a nonzero exit so CI
# fails loudly.
set -euo pipefail
# CI builds the images once and loads them into each suite's runner; set
# WANFW_IT_PREBUILT=1 to use those instead of rebuilding.
BUILD_FLAG="--build"
[ -n "${WANFW_IT_PREBUILT:-}" ] && BUILD_FLAG=""

cd "$(dirname "$0")/../../deploy"

FAILURES=0

pass() { echo "  [pass] $1"; }
fail() { echo "  [FAIL] $1"; FAILURES=$((FAILURES + 1)); }

# Runs a command inside a container; returns its exit code without letting
# `set -e` abort the whole script.
exec_in() {
  local container="$1"
  shift
  docker exec "$container" "$@"
}

echo "==> Bringing up the compose stack"
docker compose up -d $BUILD_FLAG

echo "==> Waiting for containers to settle"
sleep 5

echo "==> §12.5 assertion: tier1 cannot stat /var/run/docker.sock"
if exec_in wanfw-tier1 sh -c 'test -e /var/run/docker.sock' 2>/dev/null; then
  fail "tier1 can see /var/run/docker.sock"
else
  pass "tier1 cannot stat /var/run/docker.sock"
fi

echo "==> §12.5 assertion: tier1 cannot connect to the admin socket path"
if exec_in wanfw-tier1 sh -c 'test -e /run/wanfw-admin/admin.sock' 2>/dev/null; then
  fail "tier1 can see the admin socket path"
else
  pass "tier1 has no admin socket path"
fi

echo "==> §12.5 assertion: tier1 has no mount of wanfw_state / wanfw_secrets / wanfw_rpc_plugin"
TIER1_MOUNTS=$(docker inspect wanfw-tier1 --format '{{range .Mounts}}{{.Name}} {{end}}')
for forbidden in wanfw_wanfw_state wanfw_wanfw_secrets wanfw_wanfw_rpc_plugin; do
  if echo "$TIER1_MOUNTS" | grep -qw "$forbidden"; then
    fail "tier1 has volume $forbidden mounted"
  else
    pass "tier1 does not mount $forbidden"
  fi
done

echo "==> §12.5 assertion: pluginhost cannot stat the Docker socket"
if exec_in wanfw-pluginhost sh -c 'test -e /var/run/docker.sock' 2>/dev/null; then
  fail "pluginhost can see /var/run/docker.sock"
else
  pass "pluginhost cannot stat /var/run/docker.sock"
fi

echo "==> §12.5 assertion: pluginhost has no mount of wanfw_state / wanfw_secrets"
PLUGINHOST_MOUNTS=$(docker inspect wanfw-pluginhost --format '{{range .Mounts}}{{.Name}} {{end}}')
for forbidden in wanfw_wanfw_state wanfw_wanfw_secrets; do
  if echo "$PLUGINHOST_MOUNTS" | grep -qw "$forbidden"; then
    fail "pluginhost has volume $forbidden mounted"
  else
    pass "pluginhost does not mount $forbidden"
  fi
done

echo "==> §12.5 assertion: orchestrator's only network interface is loopback"
IFACES=$(exec_in wanfw-orchestrator sh -c 'ls /sys/class/net' 2>/dev/null || echo "UNREADABLE")
if [ "$IFACES" = "lo" ]; then
  pass "orchestrator network interfaces: lo only"
else
  fail "orchestrator has non-loopback interfaces: $IFACES"
fi

echo "==> §12.5 assertion: orchestrator only holder of /var/run/docker.sock among framework containers"
if exec_in wanfw-orchestrator sh -c 'test -S /var/run/docker.sock' 2>/dev/null; then
  pass "orchestrator holds /var/run/docker.sock"
else
  fail "orchestrator cannot see /var/run/docker.sock (expected the one holder)"
fi

echo "==> §12.5 assertion: orchestrator status/admin sockets both accept connections"
if exec_in wanfw-orchestrator curl -s --unix-socket /run/wanfw/status/orch-status.sock http://x/status >/dev/null 2>&1; then
  pass "status socket reachable"
else
  fail "status socket unreachable"
fi
if exec_in wanfw-orchestrator curl -s --unix-socket /run/wanfw-admin/admin.sock http://x/status >/dev/null 2>&1; then
  pass "admin socket reachable"
else
  fail "admin socket unreachable"
fi

echo "==> T6.3 assertion: tier1/pluginhost run non-root, no-new-privileges, zero capabilities, read-only rootfs"
for c in wanfw-tier1 wanfw-pluginhost; do
  UID_GID=$(docker inspect "$c" --format '{{.Config.User}}')
  if exec_in "$c" sh -c 'id -u' 2>/dev/null | grep -qx 0; then
    fail "$c runs as uid 0"
  else
    pass "$c does not run as uid 0 (Config.User=$UID_GID)"
  fi
  NNP=$(docker inspect "$c" --format '{{.HostConfig.SecurityOpt}}')
  echo "$NNP" | grep -q "no-new-privileges" && pass "$c has no-new-privileges" || fail "$c missing no-new-privileges ($NNP)"
  CAPDROP=$(docker inspect "$c" --format '{{.HostConfig.CapDrop}}')
  echo "$CAPDROP" | grep -qi "all" && pass "$c has cap_drop ALL" || fail "$c missing cap_drop ALL ($CAPDROP)"
  RO=$(docker inspect "$c" --format '{{.HostConfig.ReadonlyRootfs}}')
  [ "$RO" = "true" ] && pass "$c has a read-only rootfs" || fail "$c rootfs is not read-only ($RO)"
done

echo "==> T6.3 assertion: every framework container reports a healthcheck status"
for c in wanfw-tier1 wanfw-orchestrator wanfw-pluginhost; do
  echo "  waiting for $c healthcheck..."
  for _ in $(seq 1 20); do
    STATUS=$(docker inspect "$c" --format '{{.State.Health.Status}}' 2>/dev/null || echo "none")
    [ "$STATUS" = "healthy" ] && break
    sleep 3
  done
  if [ "$STATUS" = "healthy" ]; then
    pass "$c healthcheck: healthy"
  else
    fail "$c healthcheck did not reach healthy (last status: $STATUS)"
  fi
done

echo "==> Tearing down the compose stack"
docker compose down -v

echo
if [ "$FAILURES" -gt 0 ]; then
  echo "integration: $FAILURES assertion(s) failed"
  exit 1
fi
echo "integration: all §12.5 assertions passed"
