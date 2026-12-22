# syntax=docker/dockerfile:1
# Image of the `app` service: the Node server with the built web app (decision 0001).
# Node runs the server's TypeScript directly (type stripping), so the runtime stage holds the
# server and contracts sources plus production dependencies, and no build tool.
# To upgrade Node, change the tag and its digest in both stages together with .nvmrc and engines.

FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
# pnpm at the exact version of package.json's packageManager.
RUN corepack enable pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/web apps/web
RUN pnpm --filter @mezq/web build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter @mezq/server...

FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
ENV NODE_ENV=production
# The server needs neither npm nor corepack at runtime; dropping them shrinks the attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
COPY --from=prod-deps /app/package.json ./
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/apps/server/node_modules apps/server/node_modules
COPY --from=prod-deps /app/packages/contracts/package.json packages/contracts/
# pnpm links each package's own dependencies in its folder: without this one, contracts has no zod.
COPY --from=prod-deps /app/packages/contracts/node_modules packages/contracts/node_modules
COPY packages/contracts/src packages/contracts/src
COPY apps/server/package.json apps/server/
COPY apps/server/src apps/server/src
COPY --from=build /app/apps/web/dist/client apps/web/dist/client
USER node
WORKDIR /app/apps/server
EXPOSE 3000
# Node itself is PID 1 so SIGTERM reaches the server's drain (src/main.ts), not a package manager.
CMD ["node", "src/main.ts"]
