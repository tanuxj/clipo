# Clipo

AI video repurposing SaaS: upload a long video, get editable, platform-ready short clips.
Full product and engineering spec: [`ai_video_repurposing_saas_complete_spec.md`](./ai_video_repurposing_saas_complete_spec.md).

## Status

**Phases 1-9 are done** (foundation, auth and workspaces, projects and uploads, billing, ingestion, transcription, scenes and visual analysis, highlight detection, clip rendering with captions). The editor and
everything after it is not built yet; see [`int.md`](./int.md) for what is and isn't done, and [`docs/API.md`](./docs/API.md) for the API.

| Area | State |
| --- | --- |
| API (Express 5, TypeScript, Sequelize) | Running: config validation, logging, error envelope, health/readiness, rate limiting, graceful shutdown |
| Database | PostgreSQL + Sequelize + Umzug migrations (`users`, `workspaces`, `workspace_members`, `sessions`, `outbox_events`) |
| Queue | RabbitMQ topology (per-stage durable queue + retry + dead-letter) and a transactional outbox relay |
| Cache / rate limit | Redis |
| Object storage | R2-ready S3 adapter; local dev/tests use an S3-compatible container. **Not yet run against real R2** |
| AI service and workers (Python) | FastAPI health endpoints, plus the ingestion workers: FFprobe inspection and chunked audio extraction with live progress, retries, cancellation and crash recovery. Transcription (ElevenLabs Scribe, opt-in) with per-chunk saving, overlap-safe merging and SRT/VTT/TXT export; **not yet run against the real ElevenLabs API**. Scene detection and frames (local OpenCV + PySceneDetect) with face candidates, optional vision-model analysis of a few frames (**not yet run against a real model**), and Retry that resumes at the failed stage. Docs: [`docs/PIPELINE.md`](./docs/PIPELINE.md) |
| Auth and tenancy | Register/login/logout, rotating refresh tokens with theft detection, CSRF, workspaces with roles, cross-tenant isolation tests |
| Projects and uploads | Projects CRUD, direct-to-bucket uploads (single + multipart, resume, cancel, verification), video library and preview. Docs: [`docs/STORAGE.md`](./docs/STORAGE.md) |
| Billing and usage | Basic/Pro/Agency (no free plan), Dodo hosted checkout, signed-webhook activation, plan change/cancel, payment history, quota gating, reserve/settle/release usage ledger. **Not yet run against real Dodo.** Docs: [`docs/BILLING.md`](./docs/BILLING.md) |
| Web (Next.js App Router) | Mux-inspired design; working register/login, route guards, dashboard shell, settings with real account + member data |
| Infra | Docker Compose, Nginx, GitHub Actions CI |

## Layout

```
apps/api          Express API (modules/, database/, common/, config/)
apps/web          Next.js app
apps/ai-service   FastAPI service + workers (pipelines arrive in later milestones)
packages/         shared-types (contracts), config (tsconfig base)
infrastructure/   nginx, docker, monitoring, scripts
docs/             architecture and database notes
```

## Quick start

Requirements: Node 22, pnpm 8.15, Docker.

```bash
cp .env.example .env          # then adjust if a port is taken
pnpm install
pnpm infra:up                 # postgres, redis, rabbitmq
pnpm db:migrate
pnpm dev:api                  # http://localhost:4000/health/ready
pnpm dev:web                  # http://localhost:3000
```

More detail in [`DEVELOPMENT.md`](./DEVELOPMENT.md).

## Non-negotiables (from the spec)

PostgreSQL + Sequelize only (no Prisma), Dodo Payments only, RabbitMQ for background work, no heavy
processing in HTTP handlers, no fake data or fake progress in the UI.
