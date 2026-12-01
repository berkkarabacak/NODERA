FROM node:24.21.0-bookworm-slim AS build
WORKDIR /workspace
RUN npm install --global pnpm@10.24.0
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build:packages && pnpm --filter @nodera/identity build

FROM node:24.21.0-bookworm-slim
WORKDIR /workspace
ENV NODE_ENV=development
COPY --from=build /workspace /workspace
EXPOSE 4010
CMD ["node", "apps/identity/dist/main.js"]
