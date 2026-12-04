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

## Pipeline workers

Uploads are processed by two Python workers (`docs/PIPELINE.md`). They need `INTERNAL_API_TOKEN` (same value as the API) and ffmpeg.
`docker compose --profile apps up -d --build` runs them. To run them on the host instead:

```bash
cd apps/ai-service && pip install -r requirements.txt   # and install ffmpeg
export INTERNAL_API_TOKEN=... RABBITMQ_URL=amqp://clipo:clipo@localhost:5672 INTERNAL_API_URL=http://localhost:4000/internal/v1
python -m app.workers.main --stage metadata &
python -m app.workers.main --stage audio
```

Scenes are opt-in too: `SCENES_ENABLED=true` on the API and the `scenes-worker` (included in `--profile apps`; on the host,
`python -m app.workers.main --stage scenes`). It needs no key. Visual analysis adds `VISUAL_ANALYSIS_ENABLED=true`, `VISION_API_KEY`, `VISION_MODEL` (and optionally
`VISION_BASE_URL`) and `--profile visual` (or `--stage visual-analysis`). OpenCV is pinned to 4.x in `requirements.txt` on purpose; do not let it float to 5.

Highlights are opt-in: `TRANSCRIPTION_ENABLED=true HIGHLIGHTS_ENABLED=true` on the API, `LLM_API_KEY` + `LLM_MODEL` (and `LLM_BASE_URL` unless OpenAI) for the worker, and `--profile highlights`
(or `--stage highlights` on the host). Any OpenAI-compatible chat-completions endpoint works; the key never reaches the API.

Clip rendering is opt-in too: `RENDERING_ENABLED=true` on the API and `--profile rendering` (or `--stage rendering` on the host, which needs ffmpeg with libass and the DejaVu fonts on PATH). No key is involved. `docker build` the ai-service image
and run `pytest` in it: the render tests burn real captions and are skipped without ffmpeg.
The tests that detect a real face use scikit-image's bundled photograph: `pip install scikit-image` first or that one test is skipped.

Transcription is opt-in: `ELEVENLABS_API_KEY=... TRANSCRIPTION_ENABLED=true` and `docker compose --profile apps --profile transcription up -d --build`
(or `python -m app.workers.main --stage transcription` on the host). Without a key you can still exercise the whole stage against a stand-in that
speaks Scribe's documented response shape: point `ELEVENLABS_BASE_URL` at it (`host.docker.internal` from a container). **Always rebuild the `migrate`
image too** (`docker compose build` with no service list, or `up --build`): it is a separate image from `api`, and a stale one silently applies
no new migrations.

The API must be running (it creates the queues). With the compose stack the browser app is on :8080 and the bucket CORS must list that
origin (`CORS_ORIGINS=http://localhost:3000,http://localhost:8080 pnpm --filter @clipo/api storage:setup`). Build the web image with
`NEXT_PUBLIC_API_URL=/api/v1` (in Git Bash also set `MSYS_NO_PATHCONV=1`, or the value is rewritten to a Windows path).

## AI service

```bash
cd apps/ai-service
python -m venv .venv && . .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
pytest        # media tests need ffmpeg+ffprobe on PATH, otherwise they are skipped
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
