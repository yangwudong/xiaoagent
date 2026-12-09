# Multi-stage Docker build for Synology x86_64 (N100) per ADR-001 §3 & §4
FROM node:26-bookworm-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@10

WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

RUN pnpm install --frozen-lockfile

COPY packages/protocol packages/protocol
COPY packages/shared packages/shared
COPY packages/server packages/server
COPY packages/web packages/web

RUN pnpm build
RUN pnpm --filter @xiaoagent/server --prod deploy --legacy /deploy

FROM node:26-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder --chown=node:node /deploy ./
COPY --from=builder --chown=node:node /app/packages/web/dist ./web-dist
COPY --chown=node:node NOTICE README.md ./

RUN mkdir -p /data && chown -R node:node /data

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data \
    WEB_DIST_DIR=/app/web-dist \
    AGENT_TLS_PORT=3443

# 3000: Web UI + REST + audio streams (http) + legacy agent ws
# 3443: agent wss with self-signed cert pinned at pairing time (ADR-006). Map it and set
#       AGENT_TLS_PUBLIC_PORT to the host-side port, e.g. "58443:3443" + AGENT_TLS_PUBLIC_PORT=58443.
EXPOSE 3000 3443

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# ADR-001 §3: --disable-sigusr1 prevents same-uid child processes from attaching inspector
CMD ["node", "--disable-sigusr1", "dist/index.js"]
