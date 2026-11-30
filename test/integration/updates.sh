#!/usr/bin/env bash
# Image updates acceptance, against live Docker and a real (local) registry:
# a service runs its pinned image; a newer push is found and installed on
# request (notify) or on its own (auto); a broken version is rolled back
# and skipped; a fixed one is installed; a local rebuild is noticed; and a
# notify service never changes version behind your back.
set -euo pipefail
BUILD_FLAG="--build"
[ -n "${WANFW_IT_PREBUILT:-}" ] && BUILD_FLAG=""

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/../../deploy"
COMPOSE=(docker compose -f docker-compose.yml -f "$SCRIPT_DIR/fixtures/updates.compose.yml")

FAILURES=0
pass() { echo "  [pass] $1"; }
fail() { echo "  [FAIL] $1"; FAILURES=$((FAILURES + 1)); }

REGISTRY_PORT="${UPDATES_REGISTRY_PORT:-5055}"
APP="localhost:$REGISTRY_PORT/wanfw-it/app:latest"
LOCAL="wanfw-it-local:latest"
PINNED="wanfw-it-pinned:latest"

cleanup() {
  echo "==> Tearing down"
  ./wanfwctl uninstall --yes >/dev/null 2>&1 || docker rm -f wanfw-proxy wanfw_app wanfw_local wanfw_pinned >/dev/null 2>&1 || true
  "${COMPOSE[@]}" down -v >/dev/null 2>&1 || true
  docker rm -f wanfw-it-registry >/dev/null 2>&1 || true
  docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | awk '/wanfw-it|wanfw-pin/ {print $2}' | sort -u | xargs -r docker rmi -f >/dev/null 2>&1 || true
}
trap cleanup EXIT

json_field() { node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const v=($1)(JSON.parse(s));process.stdout.write(v===undefined||v===null?'':String(v))})"; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }
running_image() { docker inspect -f '{{.Image}}' "wanfw_$1" 2>/dev/null || true; }
update_field() { ./wanfwctl updates --json 2>/dev/null | json_field "u => { const s = u.services.find(x => x.serviceId === '$1'); return s && ($2)(s); }" || true; }

# A tiny image whose behaviour is chosen by $2: "ok" sleeps, "crash" exits 1.
build() {
  local ref="$1" behaviour="$2" version="$3" cmd
  if [ "$behaviour" = crash ]; then cmd='["sh","-c","echo broken; exit 1"]'; else cmd='["sh","-c","echo up; sleep 3600"]'; fi
  printf 'FROM busybox:latest\nLABEL wanfw-it.version=%s\nCMD %s\n' "$version" "$cmd" | docker build -q -t "$ref" - >/dev/null
}
# Build and push to the registry, then drop the local copy so wanfw has to find and pull it.
publish() {
  build "$APP" "$1" "$2"
  docker push -q "$APP" >/dev/null
  local id
  id="$(image_id "$APP")"
  docker rmi "$APP" >/dev/null 2>&1 || true
  echo "$id"
}

write_service() {
  local id="$1" image="$2" updates="$3"
  docker run --rm -i -v wanfw_wanfw_desired:/desired busybox sh -c "mkdir -p /desired/services && cat > /desired/services/$id.json" <<JSON
{
  "schemaVersion": 1,
  "kind": "Service",
  "metadata": { "id": "$id" },
  "spec": {
    "deploy": { "plugin": "deploy-docker", "image": "$image", "restart": "unless-stopped" },
    "expose": { "hostname": "$id.updates-e2e.test", "backendPort": 8080, "backendProtocol": "http" },
    "updates": $updates
  }
}
JSON
}

wait_for() { # seconds, description, command...
  local seconds="$1" what="$2"
  shift 2
  for _ in $(seq 1 "$seconds"); do
    if "$@"; then return 0; fi
    sleep 1
  done
  echo "    (timed out after ${seconds}s waiting for $what)"
  return 1
}

echo "==> Starting a local registry on :$REGISTRY_PORT"
docker rm -f wanfw-it-registry >/dev/null 2>&1 || true
docker run -d --name wanfw-it-registry -p "127.0.0.1:$REGISTRY_PORT:5000" registry:2 >/dev/null
docker pull -q busybox:latest >/dev/null
wait_for 30 "the registry" sh -c "docker exec wanfw-it-registry wget -q -O- http://localhost:5000/v2/ >/dev/null 2>&1"
echo "    (Docker $(docker version -f '{{.Server.Version}}'); image store: $(docker info -f '{{range .DriverStatus}}{{index . 0}}={{index . 1}} {{end}}'))"

echo "==> Bringing up the compose stack (fast update job overlay)"
"${COMPOSE[@]}" up -d $BUILD_FLAG
wait_for 120 "the orchestrator" sh -c "./wanfwctl status --json >/dev/null 2>&1"
./wanfwctl plugin trust --builtin-all --yes >/dev/null
./wanfwctl framework set >/dev/null <<'JSON'
{
  "schemaVersion": 1,
  "kind": "Framework",
  "metadata": { "id": "framework" },
  "spec": {
    "domain": "updates-e2e.test",
    "deploymentMode": "subdomain",
    "acmeEmail": "ops@updates-e2e.test",
    "roles": { "networkProvider": "network-bridge", "proxyEngine": "proxy-caddy" }
  }
}
JSON

echo "==> [1/8] A new service runs exactly the image its tag points at, pinned"
V1="$(publish ok v1)"
write_service app "$APP" '{ "mode": "notify", "check": "hourly" }'
wait_for 90 "wanfw_app on v1" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_app 2>/dev/null)\" = '$V1' ]" && pass "wanfw_app runs v1 ($V1)" || fail "wanfw_app isn't running v1 (it runs '$(running_image app)')"
PINNED_ID="$(update_field app 's => s.running && s.running.imageId')"
[ "$PINNED_ID" = "$V1" ] && pass "wanfwctl updates shows v1 as the running image" || fail "running image per wanfw: '$PINNED_ID'"
CREATED_FROM="$(docker inspect -f '{{.Config.Image}}' wanfw_app 2>/dev/null || true)"
case "$CREATED_FROM" in *@sha256:*) pass "created from its registry digest ($CREATED_FROM)" ;; *) fail "created from '$CREATED_FROM', not a digest" ;; esac

echo "==> [2/8] notify: a newer push is found, and nothing changes until asked"
V2="$(publish ok v2)"
./wanfwctl update check app >/dev/null
SUMMARY="$(update_field app 's => s.summary')"
[ "$SUMMARY" = "update-available" ] && pass "update check finds the new version" || fail "summary after check is '$SUMMARY'"
sleep 12 # a couple of update passes
[ "$(running_image app)" = "$V1" ] && pass "still running v1 (notify doesn't install)" || fail "notify installed something: $(running_image app)"

echo "==> [3/8] wanfwctl update installs it (pulling it from the registry)"
OUT="$(./wanfwctl update app 2>&1 || true)"
echo "$OUT" | grep -q "Updating app" && pass "wanfwctl update reports the install" || fail "wanfwctl update said: $OUT"
wait_for 60 "wanfw_app on v2" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_app 2>/dev/null)\" = '$V2' ]" && pass "wanfw_app now runs v2" || fail "wanfw_app runs '$(running_image app)', not v2"
wait_for 90 "the watch to finish" sh -c "./wanfwctl updates --json | grep -q '\"kind\": \"updated\"'" && pass "after the watch period it counts as updated" || fail "no 'updated' result: $(./wanfwctl updates 2>&1)"

echo "==> [4/8] auto: a crashing new version is installed on its own, then rolled back"
write_service app "$APP" '{ "mode": "auto", "check": "hourly" }'
sleep 8
BAD="$(publish crash v3-broken)"
./wanfwctl update check app >/dev/null
wait_for 60 "the broken version to be installed" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_app 2>/dev/null)\" = '$BAD' ]" && pass "auto installed the new (broken) version" || fail "auto didn't install it (running '$(running_image app)')"
wait_for 90 "the rollback" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_app 2>/dev/null)\" = '$V2' ]" && pass "rolled back to v2" || fail "not rolled back (running '$(running_image app)')"
RESULT="$(update_field app 's => s.lastResult && s.lastResult.kind + ": " + s.lastResult.detail')"
case "$RESULT" in rolled-back:*) pass "status says why: $RESULT" ;; *) fail "last result is '$RESULT'" ;; esac

echo "==> [5/8] The broken version is skipped from then on"
./wanfwctl update check app >/dev/null
sleep 12
SUMMARY="$(update_field app 's => s.summary')"
[ "$SUMMARY" = "up-to-date" ] && [ "$(running_image app)" = "$V2" ] && pass "not offered again; still on v2" || fail "summary '$SUMMARY', running '$(running_image app)'"

echo "==> [6/8] A fixed version is installed automatically"
V4="$(publish ok v4)"
./wanfwctl update check app >/dev/null
wait_for 60 "wanfw_app on v4" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_app 2>/dev/null)\" = '$V4' ]" && pass "auto installed v4" || fail "running '$(running_image app)', not v4"

echo "==> [7/8] auto: a locally rebuilt image is noticed and installed"
build "$LOCAL" ok l1
L1="$(image_id "$LOCAL")"
write_service local "$LOCAL" '{ "mode": "auto", "check": "weekly" }'
wait_for 90 "wanfw_local on l1" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_local 2>/dev/null)\" = '$L1' ]" && pass "wanfw_local runs l1" || fail "wanfw_local runs '$(running_image local)'"
build "$LOCAL" ok l2
L2="$(image_id "$LOCAL")"
wait_for 60 "wanfw_local on l2" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_local 2>/dev/null)\" = '$L2' ]" && pass "the rebuild was installed within seconds" || fail "wanfw_local still runs '$(running_image local)'"

echo "==> [8/8] notify: a rebuild never changes a running service behind your back"
build "$PINNED" ok p1
P1="$(image_id "$PINNED")"
write_service pinned "$PINNED" '{ "mode": "notify" }'
wait_for 90 "wanfw_pinned on p1" sh -c "[ \"\$(docker inspect -f '{{.Image}}' wanfw_pinned 2>/dev/null)\" = '$P1' ]" || true
build "$PINNED" ok p2
./wanfwctl reconcile >/dev/null
sleep 12
[ "$(running_image pinned)" = "$P1" ] && pass "still on p1 after a rebuild and a reconcile" || fail "the rebuild leaked in: $(running_image pinned)"
SUMMARY="$(update_field pinned 's => s.summary')"
[ "$SUMMARY" = "update-available" ] && pass "and the rebuild is offered as an update" || fail "summary '$SUMMARY'"
[ "$(image_id wanfw-pin/pinned:current)" = "$P1" ] && pass "wanfw keeps its own name on the image the service runs (wanfw-pin/pinned:current)" || fail "wanfw-pin/pinned:current is '$(image_id wanfw-pin/pinned:current)'"

echo
./wanfwctl updates || true
echo
if [ "$FAILURES" -gt 0 ]; then
  echo "==> The updater's log"
  docker logs wanfw-orchestrator 2>&1 | grep -i "updates" | tail -40 || true
  echo "updates: $FAILURES assertion(s) failed"
  exit 1
fi
echo "updates: all checks passed"
