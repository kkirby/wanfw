# Rehearsing with Let's Encrypt staging

Two ways to exercise certificate issuance without risking production rate limits:

1. **Pebble e2e**: automated, no real domain. This is what CI runs.
2. **Let's Encrypt staging**: by hand, once, against your real domain and real DNS, before your first production certificate.

## 1. Pebble e2e (automated)

```sh
bash test/integration/pebble-e2e.sh
```

This brings up the stack plus `deploy/docker-compose.pebble.yml`, which adds two pieces:
- Pebble, Let's Encrypt's ACME test server;
- `pebble-challtestsrv`, a fake DNS server.

It trusts the test-only `dns-mock` DNS provider, which writes challenge records to that fake DNS. Then it checks, against a real ACME flow:

1. **Per-service mode**: each service gets its own certificate, and the proxy serves exactly that certificate for its hostname.
2. **Challenge cleanup**: the `_acme-challenge` TXT records are cleaned up after issuance.
3. **Renewal**: a certificate backdated past the renewal window is re-issued (generation 2), and the proxy switches to it.
4. **Switching to wildcard mode**: this issues one `*.domain` certificate, and single-label hostnames move to it. A multi-label hostname keeps its own certificate. No route is ever left uncovered.
5. **Adding a service in wildcard mode** issues nothing new.
6. **Retiring the old certificate**: the per-service certificate the wildcard replaced is marked unused and not renewed.

It takes a few minutes and tears everything down afterwards.

## 2. Let's Encrypt staging (manual, real domain)

LE staging speaks the real protocol against real DNS, but its certificates chain to a root no browser trusts. That makes it a safe dress rehearsal for a new domain or DNS setup.

### Run it

1. Start the stack with the staging overlay:

   ```sh
   docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.staging-le.yml up -d --build
   ```

2. Run the setup wizard as normal: `./deploy/wanfwctl init`. It trusts only the production plugins, and checks your Namecheap credentials and allowlist on the spot.
3. Point DNS and forward ports as the wizard says, then add a simple service in the web UI. Any image with no bind mounts will do.
4. Watch it issue:

   ```sh
   wanfwctl cert list          # the certificate appears with STATUS "ok" within a few minutes
   wanfwctl services           # the service goes live once its cert is in place
   ```

   If something fails, `wanfwctl cert list` and `wanfwctl doctor` show the real error. See [troubleshooting](troubleshooting.md#a-service-has-no-trusted-certificate).
5. Confirm that the served certificate came from staging:

   ```sh
   openssl s_client -connect <host>:443 -servername <host> </dev/null 2>/dev/null | openssl x509 -noout -issuer
   ```

   The issuer must start with `(STAGING)`. If it doesn't, the overlay isn't applied.
6. Optionally, rehearse rollback: `wanfwctl cert rollback <name>`.

### Switching to production

Staging certificates are well-formed, unexpired and match your hostnames, so wanfw would keep serving them. **Remove them when you switch**:

```sh
docker compose -f deploy/docker-compose.yml up -d            # without the staging overlay
docker run --rm -v wanfw_wanfw_certs:/certs busybox sh -c 'rm -rf /certs/*'
wanfwctl reconcile
```

Routes fall back to the proxy's internal certificate until production certificates arrive, one every couple of minutes. Production Let's Encrypt has real rate limits: 50 new certificates per registered domain per week, at the time of writing. With many services, consider wildcard mode (`wanfwctl config set certs.mode wildcard`).
