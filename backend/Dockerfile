# Backend image — multi-stage, built from the REPO ROOT context.
#
# Why the root context: npm workspaces resolve @staff-scheduler/shared and the
# single lockfile from the repository root, so a backend-only context can no
# longer produce a correct node_modules tree. docker-compose passes
# `context: .` with this file as `dockerfile`.
#
# Why --ignore-scripts: the root prepare hook (husky) is dev-only and absent
# here, and npm runs even linked-workspace prepare hooks during ci — with no
# devDependencies installed that would fail. Nothing in this tree needs
# install scripts (bcrypt 6 ships prebuilt bindings, loaded at require time
# and smoke-tested after the build); @staff-scheduler/shared is compiled by
# an explicit build step instead.

FROM node:22-alpine AS base
WORKDIR /app

# Manifests only: keeps the dependency layer cacheable independent of source.
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY packages/shared/package.json packages/shared/

# Build stage: full dev install for tsc.
FROM base AS build
RUN npm ci --workspace staff-scheduler-backend --include-workspace-root=false --ignore-scripts

COPY packages/shared packages/shared
COPY backend backend

RUN npm run build --workspace @staff-scheduler/shared \
    && npm run build --workspace staff-scheduler-backend

# Production stage: runtime dependencies, compiled output and the CP-SAT solver.
# Debian, not Alpine: bookworm brings the Python 3.11 and glibc that CI runs the
# solver's parity suite on. wget is for the compose healthcheck.
FROM node:22-bookworm-slim AS production
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv wget \
    && rm -rf /var/lib/apt/lists/*

COPY backend/optimization-scripts/requirements.txt backend/optimization-scripts/
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r backend/optimization-scripts/requirements.txt
# The backend spawns `python3` from PATH.
ENV PATH=/opt/venv/bin:$PATH

COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY packages/shared/package.json packages/shared/

RUN npm ci --omit=dev --workspace staff-scheduler-backend --include-workspace-root=false --ignore-scripts \
    && npm cache clean --force

COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/backend/dist backend/dist
COPY backend/optimization-scripts backend/optimization-scripts
COPY backend/openapi backend/openapi

# Create non-root user for security
RUN groupadd --gid 1001 nodejs && \
    useradd --uid 1001 --gid nodejs --create-home nodejs && \
    mkdir -p backend/logs && \
    chown -R nodejs:nodejs /app

USER nodejs

WORKDIR /app/backend

# Health check. The health route is mounted under /api/v1 only (see
# src/app.ts): the bare /api prefix answers 308, which this probe — it does not
# follow redirects and requires a 200 — read as unhealthy, so a standalone
# `docker run` container was reported unhealthy forever. Must stay in sync
# with docker-compose.yml's healthcheck, which is what actually runs under
# `docker compose up` (compose overrides the image's HEALTHCHECK). This one is
# what standalone `docker run` / non-compose orchestrators see.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "const http = require('http'); http.get('http://localhost:3001/api/v1/health', (res) => process.exit(res.statusCode === 200 ? 0 : 1))" || exit 1

EXPOSE 3001

# Not `npm start`: npm would receive the stop signal in place of the server.
CMD ["node", "dist/index.js"]
