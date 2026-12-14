# syntax=docker/dockerfile:1
# Production image for one self-hosted Furtherwork installation.
#
# One image, six commands (see deploy/release/entrypoint.sh):
#   web, worker, migrate, bootstrap-admin, check-storage, diagnostics
#
# No outbound telemetry, no third-party services, non-root at runtime.

FROM node:24.22.1-bookworm-slim AS base
COPY --from=oven/bun:1.4.4 /usr/local/bin/bun /usr/local/bin/bun
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    DO_NOT_TRACK=1 \
    MIGRATIONS_DIR=/app/packages/db/migrations \
    FILE_ROOT=/data/attachments
RUN ln -s bun /usr/local/bin/bunx \
  && mkdir -p /data/attachments
WORKDIR /app

# Manifests and lockfile only, so dependency installs cache independently.
FROM base AS manifests
COPY package.json bun.lock ./
COPY apps/mcp/package.json apps/mcp/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/client/package.json packages/client/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json

FROM manifests AS build
RUN bun install --frozen-lockfile
# .dockerignore keeps .env*, .git, node_modules and caches out of the context.
COPY . .
# The web build needs no runtime secrets: it only resolves config per request.
RUN cd apps/web && bun run build

# Runtime: production dependencies only, plus the artifacts and sources the
# web app, worker, migration runner, and admin scripts read at run time.
FROM manifests AS runtime
RUN bun install --frozen-lockfile --production
COPY packages ./packages
COPY apps/web ./apps/web
COPY apps/worker ./apps/worker
COPY scripts ./scripts
COPY deploy/release/entrypoint.sh ./deploy/release/entrypoint.sh
COPY --from=build /app/apps/web/.next ./apps/web/.next
# scripts/*.ts import workspace packages and `postgres` from /app/node_modules,
# which a production install leaves empty at the root (they are root
# devDependencies). Link only what the runtime reads.
RUN mkdir -p /app/node_modules/@furtherwork \
  && ln -s ../../packages/contracts /app/node_modules/@furtherwork/contracts \
  && ln -s ../../packages/core /app/node_modules/@furtherwork/core \
  && ln -s ../../packages/db /app/node_modules/@furtherwork/db \
  && ln -s ../packages/db/node_modules/postgres /app/node_modules/postgres
# Drop build-only and test-only files; nothing at run time reads them.
RUN rm -rf apps/web/.next/cache apps/web/tsconfig.tsbuildinfo \
  && find apps packages scripts -name '*.test.ts' -delete \
  && find apps packages scripts -name '*.test.tsx' -delete

# Unprivileged runtime user with fixed IDs, so bind mounts stay predictable.
RUN groupadd --system --gid 10001 furtherwork \
  && useradd --system --uid 10001 --gid 10001 --home-dir /app --no-create-home \
    --shell /usr/sbin/nologin furtherwork \
  && chmod 0755 deploy/release/entrypoint.sh \
  && chown -R 10001:10001 /app /data/attachments

USER 10001:10001
EXPOSE 3000
ENTRYPOINT ["/app/deploy/release/entrypoint.sh"]
CMD ["web"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "const port = process.env.PORT || '3000'; const r = await fetch('http://127.0.0.1:' + port + '/api/health'); process.exit(r.ok ? 0 : 1);"]
