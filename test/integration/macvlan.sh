#!/usr/bin/env bash
# macvlan exposure acceptance: the proxy's address is the one wanfw
# allocated, Docker agrees, wanfw reports it, and it doesn't move.
#
# Needs a parent interface on the Docker daemon's host. On a Linux CI runner
# a dummy interface works (created below with sudo). On Colima/Docker
# Desktop the daemon runs in a VM, so create one there first and pass its
# name in, e.g.:
#   colima ssh -- sudo sh -c 'ip link add wanfw-dummy0 type dummy && ip link set wanfw-dummy0 up'
#   MACVLAN_PARENT=wanfw-dummy0 bash test/integration/macvlan.sh
set -euo pipefail
# CI builds the images once and loads them into each suite's runner; set
# WANFW_IT_PREBUILT=1 to use those instead of rebuilding.
BUILD_FLAG="--build"
[ -n "${WANFW_IT_PREBUILT:-}" ] && BUILD_FLAG=""

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/../../deploy"

FAILURES=0
pass() { echo "  [pass] $1"; }
fail() { echo "  [FAIL] $1"; FAILURES=$((FAILURES + 1)); }

PARENT="${MACVLAN_PARENT:-wanfw-dummy0}"
CREATED_PARENT=""
if [ -z "${MACVLAN_PARENT:-}" ]; then
  if ! ip link show "$PARENT" >/dev/null 2>&1; then
    echo "==> Creating dummy parent interface $PARENT"
    sudo ip link add "$PARENT" type dummy
    sudo ip link set "$PARENT" up
    CREATED_PARENT="1"
  fi
fi

SUBNET="10.123.0.0/24"
GATEWAY="10.123.0.1"
RESERVED="10.123.0.240/29"

cleanup() {
  echo "==> Tearing down"
  ./wanfwctl uninstall --yes >/dev/null 2>&1 || docker rm -f wanfw-proxy wanfw_echo wanfw_broken >/dev/null 2>&1 || true
  docker compose -f docker-compose.yml down -v >/dev/null 2>&1 || true
  docker network rm wanfw_exposure wanfw_svc_echo wanfw_svc_broken >/dev/null 2>&1 || true
  if [ -n "$CREATED_PARENT" ]; then sudo ip link del "$PARENT" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

json_field() { node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const v=($1)(JSON.parse(s));process.stdout.write(v===undefined||v===null?'':String(v))})"; }

echo "==> Bringing up the compose stack"
docker compose -f docker-compose.yml up -d $BUILD_FLAG

echo "==> Waiting for the orchestrator's admin socket"
for _ in $(seq 1 60); do
  ./wanfwctl status --json >/dev/null 2>&1 && break
  sleep 2
done

echo "==> Trusting the production built-ins"
./wanfwctl plugin trust --builtin-all --yes >/dev/null

echo "==> Binding network-macvlan on $PARENT ($SUBNET, reserved $RESERVED)"
FRAMEWORK_DOC=$(cat <<EOF
{
  "schemaVersion": 1,
  "kind": "Framework",
  "metadata": { "id": "framework" },
  "spec": {
    "domain": "macvlan-e2e.test",
    "deploymentMode": "subdomain",
    "acmeEmail": "ops@macvlan-e2e.test",
    "roles": { "networkProvider": "network-macvlan", "proxyEngine": "proxy-caddy" },
    "network": {
      "lanInterface": "$PARENT",
      "macvlan": { "parent": "$PARENT", "subnet": "$SUBNET", "reservedCidr": "$RESERVED", "gateway": "$GATEWAY" }
    }
  }
}
EOF
)
echo "$FRAMEWORK_DOC" | ./wanfwctl framework set >/dev/null

echo "==> [1/5] Waiting for the proxy to come up pinned on the macvlan network (up to 3min)"
STATUS=""
for _ in $(seq 1 90); do
  STATUS=$(./wanfwctl status --json 2>/dev/null || echo '{}')
  PINNED=$(echo "$STATUS" | json_field 's => s.exposure && s.exposure.pinned && s.exposure.actualIp')
  [ -n "$PINNED" ] && break
  sleep 2
done
REPORTED_IP=$(echo "$STATUS" | json_field 's => s.exposure && s.exposure.actualIp')
PLANNED_IP=$(echo "$STATUS" | json_field 's => s.exposure && s.exposure.plannedIp')
DOCKER_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "wanfw_exposure").IPAddress}}' wanfw-proxy 2>/dev/null || echo "")
DRIVER=$(docker network inspect -f '{{.Driver}}' wanfw_exposure 2>/dev/null || echo "")
if [ -n "$REPORTED_IP" ] && [ "$REPORTED_IP" = "$DOCKER_IP" ] && [ "$REPORTED_IP" = "$PLANNED_IP" ]; then
  pass "planned ($PLANNED_IP) = reported by wanfw ($REPORTED_IP) = what Docker says ($DOCKER_IP)"
else
  fail "address mismatch: planned='$PLANNED_IP' reported='$REPORTED_IP' docker='$DOCKER_IP' (status: $STATUS)"
fi
if [ "$DRIVER" = "macvlan" ]; then
  pass "wanfw_exposure really is a macvlan network"
else
  fail "wanfw_exposure driver is '$DRIVER', not macvlan"
fi

echo "==> [2/5] wanfwctl status names the router forward target"
HUMAN=$(./wanfwctl status 2>&1 || true)
if echo "$HUMAN" | grep -q "WAN:443 -> $DOCKER_IP:443"; then
  pass "status prints 'WAN:443 -> $DOCKER_IP:443'"
else
  fail "status doesn't name the forward target: $HUMAN"
fi

MAC_BEFORE=$(docker inspect -f '{{(index .NetworkSettings.Networks "wanfw_exposure").MacAddress}}' wanfw-proxy 2>/dev/null || echo "")
PROXY_ID_BEFORE=$(docker inspect -f '{{.Id}}' wanfw-proxy 2>/dev/null || echo "")

echo "==> [3/5] Adding a service doesn't move -- or even restart -- the proxy"
docker run --rm -v wanfw_wanfw_desired:/desired busybox sh -c "mkdir -p /desired/services && cat > /desired/services/echo.json <<EOF
{
  \"schemaVersion\": 1,
  \"kind\": \"Service\",
  \"metadata\": { \"id\": \"echo\" },
  \"spec\": {
    \"deploy\": { \"plugin\": \"deploy-docker\", \"image\": \"busybox:latest\", \"cmd\": [\"sleep\", \"3600\"] },
    \"expose\": { \"hostname\": \"echo.macvlan-e2e.test\", \"backendPort\": 8080, \"backendProtocol\": \"http\" }
  }
}
EOF
"
for _ in $(seq 1 60); do
  docker inspect -f '{{.State.Running}}' wanfw_echo 2>/dev/null | grep -q true && break
  sleep 2
done
sleep 5
IP_AFTER=$(docker inspect -f '{{(index .NetworkSettings.Networks "wanfw_exposure").IPAddress}}' wanfw-proxy 2>/dev/null || echo "")
MAC_AFTER=$(docker inspect -f '{{(index .NetworkSettings.Networks "wanfw_exposure").MacAddress}}' wanfw-proxy 2>/dev/null || echo "")
if [ -n "$IP_AFTER" ] && [ "$IP_AFTER" = "$DOCKER_IP" ] && [ "$MAC_AFTER" = "$MAC_BEFORE" ]; then
  pass "proxy still at $IP_AFTER with MAC $MAC_AFTER after adding a service"
else
  fail "proxy moved: $DOCKER_IP/$MAC_BEFORE -> $IP_AFTER/$MAC_AFTER"
fi
PROXY_ID_AFTER=$(docker inspect -f '{{.Id}}' wanfw-proxy 2>/dev/null || echo "")
if [ -n "$PROXY_ID_AFTER" ] && [ "$PROXY_ID_AFTER" = "$PROXY_ID_BEFORE" ]; then
  pass "the proxy container was not recreated (it joined the new service's network in place)"
else
  fail "the proxy container was recreated when a service was added ($PROXY_ID_BEFORE -> $PROXY_ID_AFTER)"
fi
if docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' wanfw-proxy | grep -q wanfw_svc_echo; then
  pass "the proxy is attached to wanfw_svc_echo"
else
  fail "the proxy isn't attached to the new service's network"
fi

echo "==> [4/5] An orchestrator restart doesn't move the proxy either"
docker restart wanfw-orchestrator >/dev/null
sleep 20
IP_RESTART=$(docker inspect -f '{{(index .NetworkSettings.Networks "wanfw_exposure").IPAddress}}' wanfw-proxy 2>/dev/null || echo "")
if [ "$IP_RESTART" = "$DOCKER_IP" ]; then
  pass "proxy still at $IP_RESTART after an orchestrator restart"
else
  fail "proxy moved across an orchestrator restart: $DOCKER_IP -> $IP_RESTART"
fi

echo "==> [5/5] One broken service doesn't take the others down"
docker run --rm -i -v wanfw_wanfw_desired:/desired busybox sh -c 'cat > /desired/services/broken.json' <<'JSON'
{
  "schemaVersion": 1,
  "kind": "Service",
  "metadata": { "id": "broken" },
  "spec": {
    "deploy": { "plugin": "deploy-docker", "image": "wanfw-does-not-exist.invalid/nope:latest" },
    "expose": { "hostname": "broken.macvlan-e2e.test", "backendPort": 80, "backendProtocol": "http" }
  }
}
JSON
BROKEN_PHASE=""
for _ in $(seq 1 60); do
  BROKEN_PHASE=$(docker run --rm -v wanfw_wanfw_status:/status busybox cat /status/services/broken.json 2>/dev/null | json_field 's => s.phase' || true)
  [ "$BROKEN_PHASE" = "error" ] && break
  sleep 2
done
ECHO_PHASE=$(docker run --rm -v wanfw_wanfw_status:/status busybox cat /status/services/echo.json 2>/dev/null | json_field 's => s.phase' || true)
FRAMEWORK_PHASE=$(./wanfwctl status --json 2>/dev/null | json_field 's => s.phase' || true)
if [ "$BROKEN_PHASE" = "error" ]; then
  pass "the broken service reports phase=error"
else
  fail "the broken service's phase is '$BROKEN_PHASE', not error"
fi
# This test binds no cert issuer, so the healthy service is `degraded` (no
# trusted cert for its hostname) rather than `live` -- what matters is that
# the broken service didn't make it `error` or stop it.
if [ "$ECHO_PHASE" != "error" ] && [ -n "$ECHO_PHASE" ] && docker inspect -f '{{.State.Running}}' wanfw_echo 2>/dev/null | grep -q true; then
  pass "the healthy service is unaffected (phase '$ECHO_PHASE', container running)"
else
  fail "the healthy service was affected (phase '$ECHO_PHASE')"
fi
if [ "$FRAMEWORK_PHASE" = "degraded" ]; then
  pass "the framework reports degraded (not error) with one failing service"
else
  fail "framework phase is '$FRAMEWORK_PHASE', expected degraded"
fi

echo
if [ "$FAILURES" -gt 0 ]; then
  echo "macvlan: $FAILURES assertion(s) failed"
  exit 1
fi
echo "macvlan: all checks passed"
