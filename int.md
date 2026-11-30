# int.md – implementation notes, gaps and test status

Last updated: 2026-11-30 (Milestone 1 – Foundation)

## Implemented and verified

- API boots against real Postgres, Redis and RabbitMQ; `/health/live` and `/health/ready` return real
  dependency status (503 + generic error text when a dependency is down).
- Migrations apply, revert one step, and re-apply cleanly on PostgreSQL 16 (advisory-locked runner).
- Transactional outbox: a `PENDING` row is relayed to the durable `clipo.ingestion` queue and marked
  `PUBLISHED` (checked manually against the local RabbitMQ).
- Jest: 16 tests (health, error envelope, CORS allow-list, request-id, validation middleware, env
  validation, RabbitMQ topology, job state machine). Pytest: 3 tests (AI service health).
- Typecheck, ESLint and Next.js production build pass.

## Not built yet (by milestone)

- M2 auth/tenancy: no register/login endpoints, no auth middleware, no workspace authorization. The
  `users`/`sessions`/`workspace_members` tables exist but nothing uses them. Web auth pages are shells and
  say so.
- M3+ R2 uploads, Dodo billing, ingestion pipeline, transcription, highlights, editor, publishing:
  untouched. Env vars are listed in `.env.example` as `[planned]` and are not validated yet.
- Socket.IO realtime: Nginx route reserved, no server code.
- Sentry: backend init + scrubbing implemented but **untested with a real DSN**; web has no Sentry yet.
- `packages/api-contracts`, `packages/validation`, most `docs/*.md` from the spec layout are not created.
- Queue consumers/workers: only publishing + topology exist. Retry/dead-letter routing is declared, but no
  consumer applies it yet.
- Playwright and integration/failure tests: not set up.

## Known limitations / decisions to revisit

- **Docker images**: the API image was built and run against the compose infra (non-root, `ready` 200,
  clean SIGTERM shutdown, compiled migration runner works). The **web and ai-service images were not
  built locally** (CI builds them); `docker compose --profile apps up` and Nginx are untested end to end.
- **Windows**: `next build` standalone output is opt-in (`NEXT_OUTPUT=standalone`, set in the web
  Dockerfile) because tracing creates symlinks that Windows blocks without Developer Mode.
- **Dev ports**: 5432 is reserved on this machine; local `.env` uses `POSTGRES_PORT=5436`.
- **Versions**: TypeScript is pinned to 5.9 (7.x breaks ts-jest/typescript-eslint). Zod 4, Express 5,
  Sentry SDK 11 and ESLint 10 are the versions `pnpm add` resolved; re-check on upgrades.
- Rate limiting is Redis-backed and fails open if Redis is down (intentional: never take the API down).
- The outbox relay runs inside the API process (`OUTBOX_PUBLISHER_ENABLED`). Move it to the
  scheduler-worker before scaling API replicas heavily; it is multi-process safe (`SKIP LOCKED`).
- The web dashboard "API connected" indicator calls `GET /api/v1`; it requires the API origin in
  `CORS_ORIGINS` when the web app and API are on different origins.
- Not a git repository yet (the parent folder had no `.git`); run `git init` when ready.
