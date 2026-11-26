# T6.3: base image pinned by digest (node:22-bookworm-slim); re-resolve and bump when intentionally upgrading Node.
FROM node@sha256:53ada149d435c38b14476cb57e4a7da73c15595aba79bd6971b547ceb6d018bf AS base
RUN corepack enable
WORKDIR /app

FROM base AS deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY plugins ./plugins
RUN pnpm install --frozen-lockfile

FROM deps AS build
RUN pnpm --filter @wanfw/core-schemas... --filter @wanfw/pluginhost... --filter @wanfw/plugin-sdk... --filter @wanfw/plugin-deploy-docker... --filter @wanfw/plugin-network-bridge... --filter @wanfw/plugin-network-macvlan... --filter @wanfw/plugin-proxy-caddy... --filter @wanfw/plugin-dns-namecheap... --filter @wanfw/plugin-cert-letsencrypt-dns01... --filter @wanfw/plugin-dns-mock... build

FROM base AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends util-linux \
    && rm -rf /var/lib/apt/lists/*
# Two users defined per ADR-3's design (supervisor vs. spawned children as a
# distinct uid); dropping privilege from the supervisor to wanfw-plugin at
# spawn time requires the supervisor to hold CAP_SETUID/CAP_SETGID, which is
# real complexity ADR-3 itself flags as a rejected-alternative tradeoff.
# Deviation for T2.6 (recorded in docs/internal/PROGRESS.md): the supervisor runs as
# `wanfw` non-root and children currently inherit that same uid rather than
# `wanfw-plugin` -- no privileged parent, so no cross-uid separation yet.
# Revisit with T6.3 hardening (grant CAP_SETUID+CAP_SETGID and drop them
# again immediately after spawn, or move to a setuid helper).
RUN groupadd --system wanfw && useradd --system --gid wanfw --home-dir /app --shell /usr/sbin/nologin wanfw \
    && groupadd --system wanfw-plugin && useradd --system --gid wanfw-plugin --home-dir /app --shell /usr/sbin/nologin wanfw-plugin
WORKDIR /app
# Built-in bundles are assembled by the same script the orchestrator image
# uses (deploy/assemble-builtins.sh), so both carry byte-identical copies:
# the orchestrator re-trusts a built-in at boot when its own copy's hash
# changes, and doctor flags any drift between the two images.
COPY --from=build /app /app
COPY deploy/assemble-builtins.sh /usr/local/bin/assemble-builtins.sh
RUN mkdir -p /data/bundles /run/wanfw \
    && sh /usr/local/bin/assemble-builtins.sh /app /app/builtins \
    && chown -R wanfw:wanfw /data /run/wanfw /app/builtins
ENV NODE_ENV=production
ENV WANFW_BUILTINS_DIR=/app/builtins
USER wanfw
WORKDIR /app/packages/pluginhost
CMD ["node", "dist/main.js"]
