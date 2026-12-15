FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS base
RUN apt-get update && apt-get install --no-install-recommends -y ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS build
RUN npm install --global pnpm@10.24.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/core/package.json packages/core/
RUN pnpm install --frozen-lockfile
COPY packages ./packages
COPY apps/web ./apps/web
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker
COPY scripts/migrate-production.mjs ./scripts/
RUN pnpm build:packages && pnpm --filter @nodera/api --filter @nodera/worker build \
    && pnpm --filter @nodera/web build

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /workspace /workspace
RUN mkdir -p apps/web/.next/cache && chown -R node:node apps/web/.next/cache
USER node
CMD ["node", "apps/api/dist/main.js"]
