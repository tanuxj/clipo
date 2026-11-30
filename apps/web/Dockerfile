# syntax=docker/dockerfile:1.7
# Build context is the repo root:  docker build -f apps/web/Dockerfile .

FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@8.15.4 --activate
WORKDIR /repo

FROM base AS build
ARG NEXT_PUBLIC_API_URL=/api/v1
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL \
    NEXT_OUTPUT=standalone \
    NEXT_TELEMETRY_DISABLED=1
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages ./packages
COPY apps/web ./apps/web
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @clipo/web...
RUN pnpm --filter @clipo/shared-types build && pnpm --filter @clipo/web build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
RUN addgroup -S clipo && adduser -S clipo -G clipo
# Standalone output mirrors the monorepo layout (outputFileTracingRoot = repo root).
COPY --from=build --chown=clipo:clipo /repo/apps/web/.next/standalone ./
COPY --from=build --chown=clipo:clipo /repo/apps/web/.next/static ./apps/web/.next/static
USER clipo
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
