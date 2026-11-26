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
# The built-in plugins are built here too: the orchestrator ships its own copy
# of every built-in bundle (assembled below), the source of truth for
# boot-time built-in upgrades -- never the pluginhost's copy.
RUN pnpm --filter @wanfw/core-schemas... --filter @wanfw/orchestrator... --filter @wanfw/wanfwctl... --filter @wanfw/plugin-deploy-docker... --filter @wanfw/plugin-network-bridge... --filter @wanfw/plugin-network-macvlan... --filter @wanfw/plugin-proxy-caddy... --filter @wanfw/plugin-dns-namecheap... --filter @wanfw/plugin-cert-letsencrypt-dns01... --filter @wanfw/plugin-dns-mock... build

FROM base AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends curl gosu \
    && rm -rf /var/lib/apt/lists/*
RUN groupadd --system wanfw && useradd --system --gid wanfw --home-dir /app --shell /usr/sbin/nologin wanfw
WORKDIR /app
COPY --from=build /app /app
COPY deploy/assemble-builtins.sh /usr/local/bin/assemble-builtins.sh
RUN sh /usr/local/bin/assemble-builtins.sh /app /app/builtins
RUN mkdir -p /data/state /data/secrets /data/desired /data/status /data/staging /data/bundles /data/certs /data/proxycfg \
      /run/wanfw/status /run/wanfw/plugin /run/wanfw-admin \
    && chown -R wanfw:wanfw /data /run/wanfw /run/wanfw-admin
RUN printf '#!/bin/sh\nexec node /app/packages/wanfwctl/dist/main.js "$@"\n' > /usr/local/bin/wanfwctl-inner \
    && chmod +x /usr/local/bin/wanfwctl-inner
COPY deploy/orchestrator-entrypoint.sh /usr/local/bin/orchestrator-entrypoint.sh
RUN chmod +x /usr/local/bin/orchestrator-entrypoint.sh
ENV NODE_ENV=production
ENV WANFW_BUILTINS_DIR=/app/builtins
WORKDIR /app/packages/orchestrator
ENTRYPOINT ["/usr/local/bin/orchestrator-entrypoint.sh"]
CMD ["node", "dist/main.js"]
