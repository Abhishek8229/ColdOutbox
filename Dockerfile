# syntax=docker/dockerfile:1
#
# ColdOutbox self-hosting image (S09). One image runs the API (which serves
# the web app), the worker, migrations and the `ops` commands, so every
# service of an installation runs the same version.
#
#   docker build -t coldoutbox:<version> --build-arg COLDOUTBOX_VERSION=<version> .
#
# Build it away from a busy production host. The base image is pinned by
# digest; Alpine packages are pinned to a version series. See
# docs/self-hosting.md.

ARG NODE_IMAGE=node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

# ---------------------------------------------------------------------------
# Locked dependencies for the build (development tools included).
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PNPM_HOME=/pnpm
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/contracts/package.json packages/contracts/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/providers/package.json packages/providers/
COPY packages/runtime/package.json packages/runtime/
RUN --mount=type=cache,id=coldoutbox-pnpm,target=/pnpm/store pnpm install --frozen-lockfile

# ---------------------------------------------------------------------------
# Compile the packages, the API, the worker and the web app.
# ---------------------------------------------------------------------------
FROM deps AS build
ARG COLDOUTBOX_VERSION=0.0.0-local
COPY tsconfig.base.json tsconfig.json ./
COPY apps apps
COPY packages packages
ENV COLDOUTBOX_VERSION=${COLDOUTBOX_VERSION}
RUN pnpm -r build

# ---------------------------------------------------------------------------
# Production dependencies of the API and worker only (the web app is static).
# ---------------------------------------------------------------------------
FROM deps AS prod
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules
RUN --mount=type=cache,id=coldoutbox-pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@coldoutbox/api..." --filter "@coldoutbox/worker..."
COPY --from=build /src/apps/api/dist apps/api/dist
COPY --from=build /src/apps/worker/dist apps/worker/dist
COPY --from=build /src/apps/web/dist apps/web/dist
COPY --from=build /src/packages/contracts/dist packages/contracts/dist
COPY --from=build /src/packages/core/dist packages/core/dist
COPY --from=build /src/packages/db/dist packages/db/dist
COPY --from=build /src/packages/db/migrations packages/db/migrations
COPY --from=build /src/packages/providers/dist packages/providers/dist
COPY --from=build /src/packages/runtime/dist packages/runtime/dist

# ---------------------------------------------------------------------------
# Runtime: Node.js, the PostgreSQL 18 client tools and age for backups.
# Runs as the unprivileged `node` user; the file system can be read-only.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG COLDOUTBOX_VERSION=0.0.0-local
RUN apk add --no-cache "postgresql18-client~18.7" "age~1.4" \
 && mkdir -p /backups \
 && chown node:node /backups \
 && chmod 0700 /backups
WORKDIR /app
COPY --from=prod /src /app
ENV NODE_ENV=production \
    APP_ENV=production \
    COLDOUTBOX_VERSION=${COLDOUTBOX_VERSION} \
    API_HOST=0.0.0.0 \
    API_PORT=4310 \
    BACKUP_DIR=/backups
COPY LICENSE ./
LABEL org.opencontainers.image.title="ColdOutbox" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.description="Cold email made simple. Self-hosted API, worker and operator tools." \
      org.opencontainers.image.source="https://github.com/Abhishek8229/ColdOutbox" \
      org.opencontainers.image.version="${COLDOUTBOX_VERSION}"
USER node
EXPOSE 4310
CMD ["node", "apps/api/dist/main.js"]
