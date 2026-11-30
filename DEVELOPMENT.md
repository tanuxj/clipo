# Development

## Prerequisites

Node 22 (`.nvmrc`), pnpm 8.15.4 (`corepack enable`), Docker, Python 3.12 for the AI service.

## First run

```bash
cp .env.example .env
pnpm install
pnpm infra:up
pnpm db:migrate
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
| `pnpm infra:up` / `infra:down` | Start/stop Postgres, Redis, RabbitMQ |

`pnpm test` needs Postgres running (`pnpm infra:up`): it creates and migrates a dedicated `clipo_test` database
and runs the API integration tests against it. It never touches your dev database.

RabbitMQ management UI: http://localhost:15672 (credentials from `.env`).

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
