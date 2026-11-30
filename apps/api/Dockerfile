# syntax=docker/dockerfile:1.7
# Build context is the repo root:  docker build -f apps/api/Dockerfile .

FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@8.15.4 --activate
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages ./packages
COPY apps/api ./apps/api
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @clipo/api...
RUN pnpm --filter @clipo/shared-types build \
 && pnpm --filter @clipo/api build \
 && pnpm --filter @clipo/api --prod deploy /out

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Run as an unprivileged user.
RUN addgroup -S clipo && adduser -S clipo -G clipo
COPY --from=build --chown=clipo:clipo /out ./
USER clipo
EXPOSE 4000
# exec form so SIGTERM reaches node and graceful shutdown runs.
CMD ["node", "dist/server.js"]
