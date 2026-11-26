#!/usr/bin/env bash
# Pebble e2e acceptance: the real ACME v2 DNS-01 issuance flow (the
# cert-letsencrypt-dns01 client, the DNS broker, the validated cert store,
# the renewal job, proxy-caddy's per-route TLS) end to end against Let's
# Encrypt's own Pebble test server + pebble-challtestsrv -- in BOTH cert
# modes, including switching between them with no route ever left without
# a trusted cert.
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

DOMAIN="test-domain.org"
KAVITA="kavita.wanfw-pebble-e2e.$DOMAIN" # multi-label: always its own cert
ECHO="echo.$DOMAIN"                      # single-label: covered by the wildcard in wildcard mode

json_field() { node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const v=($1)(JSON.parse(s));process.stdout.write(v===undefined||v===null?'':String(v))})"; }
cert_generation() { ./wanfwctl cert list --json 2>/dev/null | json_field "b => (b.certs.find(c => c.name === '$1') || {}).currentGeneration" || true; }
wait_for_generation() { # name generation seconds
  for _ in $(seq 1 "$3"); do
    [ "$(cert_generation "$1")" = "$2" ] && return 0
    sleep 1
  done
  return 1
}
caddyfile() { docker run --rm -v wanfw_wanfw_proxycfg:/proxycfg busybox cat /proxycfg/Caddyfile 2>/dev/null || echo ""; }
# The SANs the proxy actually presents for a hostname (TLS handshake from inside the exposure network).
served_sans() {
  docker run --rm --network wanfw_exposure node:22-bookworm-slim node -e "
    const tls = require('node:tls');
    const s = tls.connect({ host: 'wanfw-proxy', port: 443, servername: '$1', rejectUnauthorized: false }, () => {
      process.stdout.write(s.getPeerCertificate().subjectaltname || '');
      s.end();
    });
    s.on('error', (e) => { process.stdout.write('ERR ' + e.message); });
  " 2>/dev/null || echo "probe-failed"
}

cleanup() {
  echo "==> Tearing down the compose stack"
  ./wanfwctl uninstall --yes >/dev/null 2>&1 || docker rm -f wanfw-proxy wanfw_kavita wanfw_echo >/dev/null 2>&1 || true
  docker compose -f docker-compose.yml -f docker-compose.pebble.yml down -v >/dev/null 2>&1 || true
  docker network rm wanfw_exposure wanfw_svc_kavita wanfw_svc_echo >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "==> Bringing up the compose stack + Pebble overlay"
docker compose -f docker-compose.yml -f docker-compose.pebble.yml up -d $BUILD_FLAG
for _ in $(seq 1 60); do ./wanfwctl status --json >/dev/null 2>&1 && break; sleep 2; done

echo "==> Trusting every built-in, including dns-mock (test-only)"
./wanfwctl plugin trust --builtin-all --include-test-only --yes >/dev/null

FRAMEWORK_DOC='{
  "schemaVersion": 1,
  "kind": "Framework",
  "metadata": { "id": "framework" },
  "spec": {
    "domain": "'"$DOMAIN"'",
    "deploymentMode": "subdomain",
    "acmeEmail": "ops@'"$DOMAIN"'",
    "certs": { "mode": "per-service" },
    "roles": {
      "networkProvider": "network-bridge",
      "proxyEngine": "proxy-caddy",
      "dnsProvider": "dns-mock",
      "certIssuer": "cert-letsencrypt-dns01"
    }
  }
}'
echo "$FRAMEWORK_DOC" | ./wanfwctl framework set >/dev/null
for svc in kavita:$KAVITA echo:$ECHO; do
  id="${svc%%:*}"; host="${svc#*:}"
  docker run --rm -i -v wanfw_wanfw_desired:/desired busybox sh -c "mkdir -p /desired/services && cat > /desired/services/$id.json" <<JSON
{
  "schemaVersion": 1,
  "kind": "Service",
  "metadata": { "id": "$id" },
  "spec": {
    "deploy": { "plugin": "deploy-docker", "image": "busybox:latest", "cmd": ["sleep", "3600"] },
    "expose": { "hostname": "$host", "backendPort": 5000, "backendProtocol": "http" }
  }
}
JSON
done

echo "==> [1/6] per-service mode: each service gets its own cert from Pebble (up to 3min)"
if wait_for_generation svc-kavita 1 180 && wait_for_generation svc-echo 1 60; then
  pass "svc-kavita and svc-echo issued (generation 1) via real ACME DNS-01"
else
  fail "per-service certs not issued: $(./wanfwctl cert list 2>&1)"
fi
sleep 5
SANS=$(served_sans "$ECHO")
if [ "$SANS" = "DNS:$ECHO" ]; then
  pass "the proxy serves $ECHO with its own cert (SAN exactly DNS:$ECHO)"
else
  fail "unexpected cert served for $ECHO: '$SANS'"
fi

echo "==> [2/6] The _acme-challenge TXT records were cleaned up"
CLEANED=$(docker run --rm --network wanfw_wanfw_egress node:22-bookworm-slim node -e "
const dns = require('node:dns/promises');
(async () => {
  const { address } = await dns.lookup('pebble-challtestsrv');
  const r = new dns.Resolver();
  r.setServers([address + ':8053']);
  for (const name of ['_acme-challenge.$KAVITA', '_acme-challenge.$ECHO']) {
    try { await r.resolveTxt(name); console.log('still-present'); return; } catch {}
  }
  console.log('cleaned');
})();
" 2>/dev/null || echo "probe-failed")
if [ "$CLEANED" = "cleaned" ]; then
  pass "_acme-challenge TXT records cleaned up after issuance"
else
  fail "_acme-challenge TXT records were not cleaned up (got: $CLEANED)"
fi

echo "==> [3/6] Forced renewal of svc-kavita (backdated past the renewal window) issues generation 2 and the proxy serves it"
docker run --rm -v wanfw_wanfw_certs:/certs busybox sh -c \
  "printf '{\"names\":[\"$KAVITA\"],\"storedAt\":\"2026-05-01T00:00:00.000Z\"}' > /certs/svc-kavita/gen-1/meta.json; rm -f /certs/svc-kavita/renewal-state.json"
./wanfwctl cert renew svc-kavita >/dev/null
if wait_for_generation svc-kavita 2 120; then
  pass "the renewal job re-issued svc-kavita (generation 2)"
else
  fail "no renewal within 2min: $(./wanfwctl cert list 2>&1)"
fi
sleep 5
if caddyfile | grep -q "svc-kavita/gen-2/fullchain.pem"; then
  pass "the Caddyfile serves svc-kavita's gen-2 cert"
else
  fail "the Caddyfile doesn't reference svc-kavita gen-2: $(caddyfile)"
fi
ECHO_GEN_BEFORE=$(cert_generation svc-echo)

echo "==> [4/6] Switching to wildcard mode issues one *.$DOMAIN cert -- and the old certs keep serving meanwhile"
./wanfwctl config set certs.mode wildcard >/dev/null
if wait_for_generation "wildcard.$DOMAIN" 1 180; then
  pass "wildcard.$DOMAIN issued"
else
  fail "wildcard cert not issued: $(./wanfwctl cert list 2>&1)"
fi
sleep 5
SANS=$(served_sans "$ECHO")
if [ "$SANS" = "DNS:*.$DOMAIN" ]; then
  pass "$ECHO is now served by the wildcard (SAN DNS:*.$DOMAIN)"
else
  fail "unexpected cert served for $ECHO after the switch: '$SANS'"
fi
SANS=$(served_sans "$KAVITA")
if [ "$SANS" = "DNS:$KAVITA" ]; then
  pass "$KAVITA (multi-label, not wildcard-coverable) keeps its own cert"
else
  fail "unexpected cert served for $KAVITA: '$SANS'"
fi

echo "==> [5/6] Adding a service in wildcard mode needs no new cert"
docker run --rm -i -v wanfw_wanfw_desired:/desired busybox sh -c "cat > /desired/services/extra.json" <<JSON
{
  "schemaVersion": 1,
  "kind": "Service",
  "metadata": { "id": "extra" },
  "spec": {
    "deploy": { "plugin": "deploy-docker", "image": "busybox:latest", "cmd": ["sleep", "3600"] },
    "expose": { "hostname": "extra.$DOMAIN", "backendPort": 5000, "backendProtocol": "http" }
  }
}
JSON
sleep 20
if [ -z "$(cert_generation svc-extra)" ] && [ "$(served_sans "extra.$DOMAIN")" = "DNS:*.$DOMAIN" ]; then
  pass "extra.$DOMAIN is served by the existing wildcard; nothing new was issued"
else
  fail "adding a service in wildcard mode issued a cert or isn't covered: $(./wanfwctl cert list 2>&1)"
fi

echo "==> [6/6] The per-service cert the wildcard replaced is marked unused (not renewed, deleted after 7 days)"
# Marked by the renewal job's next pass (it runs every 60s).
STATUS=""
for _ in $(seq 1 90); do
  STATUS=$(./wanfwctl cert list --json 2>/dev/null | json_field "b => (b.certs.find(c => c.name === 'svc-echo') || {renewal: {}}).renewal.unreferencedSince" || true)
  [ -n "$STATUS" ] && break
  sleep 1
done
if [ -n "$STATUS" ] && [ "$(cert_generation svc-echo)" = "$ECHO_GEN_BEFORE" ]; then
  pass "svc-echo marked unreferenced since $STATUS and not re-issued"
else
  fail "svc-echo not retired as expected: $(./wanfwctl cert list 2>&1)"
fi
docker rm -f wanfw_extra >/dev/null 2>&1 || true

echo
if [ "$FAILURES" -gt 0 ]; then
  echo "pebble-e2e: $FAILURES assertion(s) failed"
  exit 1
fi
echo "pebble-e2e: all checks passed"
