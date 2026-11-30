# Development

## Prerequisites

Node 22 (`.nvmrc`), pnpm 8.15.4 (`corepack enable`), Docker, Python 3.12 for the AI service.

## First run

```bash
cp .env.example .env
pnpm install
pnpm infra:up          # postgres, redis, rabbitmq and an S3-compatible store
pnpm db:migrate
pnpm storage:setup     # create the dev bucket + CORS (re-run if the web origin changes)
```

If a default port is taken or reserved (Windows often reserves 5432), set `POSTGRES_PORT` in `.env` and
update `DATABASE_URL` to match. Same for `REDIS_PORT` and `RABBITMQ_PORT`.

## Daily commands

| Command | What it does |
| --- | --- |
| `pnpm dev:api` | API with reload (rebuilds `shared-types` first) |
| `pnpm dev:web` | Next.js dev server |
| `pnpm typecheck` / `pnpm lint` / `pnpm test` / `pnpm build` | Same checks CI runs |
| `pnpm db:migrate` / `db:migrate:down` / `db:status` | Apply, revert one, or list migrations |
| `pnpm infra:up` / `infra:down` | Start/stop Postgres, Redis, RabbitMQ, S3 store |
| `pnpm billing:check` | With real Dodo keys: verify products exist and match Clipo's prices (`--checkout` makes a test checkout URL) |
| `pnpm storage:setup` | Create the bucket if missing and apply CORS + multipart cleanup rules |

`pnpm test` needs `pnpm infra:up`: it creates and migrates a dedicated `clipo_test` database and uses a separate
`clipo-test` bucket on the real S3-compatible store. It never touches your dev database or bucket.

For browser testing of the multipart path without a 100 MB file, start the API with
`UPLOAD_MULTIPART_THRESHOLD_BYTES=6291456 UPLOAD_PART_SIZE_BYTES=5242880`.

RabbitMQ management UI: http://localhost:15672 (credentials from `.env`).

## Billing locally

There is no free plan, so a new account cannot create projects or upload until it has a subscription. Without Dodo credentials
nobody can subscribe. Two options:

- **Real Dodo test mode:** set `DODO_API_KEY`, `DODO_WEBHOOK_SECRET`, the six `DODO_PRODUCT_*` ids, expose the API with a tunnel and add it as
  a webhook endpoint in Dodo, then run `pnpm billing:check`. See `docs/BILLING.md`.
- **No Dodo:** `PAYMENTS_MODE=fake` (needs `DODO_WEBHOOK_SECRET`; never allowed in production) and activate plans by sending signed webhooks.
  Handy for UI work. Tests do this automatically.

## Full stack in Docker

The API image runs with `NODE_ENV=production`, which rejects placeholder secrets. Put a real value in `.env` first:
`ACCESS_TOKEN_SECRET=$(openssl rand -base64 48)`.

```bash
docker compose --profile apps up -d --build   # migrate -> api, web, ai-service, nginx on :8080
```

## AI service

```bash
cd apps/ai-service
python -m venv .venv && . .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
pytest
uvicorn app.main:app --reload --port 8000
```

## Conventions

- API modules follow `module.routes / controller / service / repository / validation / types` (spec §3).
  Controllers are thin, services hold business logic, repositories own queries and return DTOs.
- Every schema change is a new migration in `apps/api/src/database/migrations`. Never use
  `sequelize.sync()` against a real database.
- Anything that must trigger background work writes an `outbox_events` row in the same transaction
  (`enqueueOutboxEvent`); never publish to RabbitMQ from a request handler.
- New environment variables go in `.env.example` and in `apps/api/src/config/env.ts`.
- Shared contracts live in `packages/shared-types`; mirror queue/status constants in
  `apps/ai-service/app/core/constants.py`.
