# syntax=docker/dockerfile:1
# One shared local image: Node runtime + Bun for TS sources (migrate/worker).
FROM node:24.22.1-bookworm-slim AS base
COPY --from=oven/bun:1.4.4 /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx \
  && groupadd --system app \
  && useradd --system --gid app --home-dir /app app \
  && mkdir -p /data/attachments \
  && chown app:app /data/attachments
WORKDIR /app

# Frozen install from workspace manifests only, before copying source.
COPY package.json bun.lock ./
COPY apps/mcp/package.json apps/mcp/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/client/package.json packages/client/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
RUN bun install --frozen-lockfile

# Runtime source incl. packages/db/migrations, scripts/migrate.ts,
# apps/worker/src/main.ts and apps/web (built below). .dockerignore keeps
# .env*, .git, node_modules and build caches out of the context.
COPY . .

# Build web only; needs no runtime secrets/env at build time.
RUN cd /app/apps/web && bun run build \
  && chown -R app:app /app

USER app
ENV NODE_ENV=production
