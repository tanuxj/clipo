# Architecture

## Services

```
Browser ──> Nginx ──> web (Next.js)
               └────> api (Express) ──> PostgreSQL   (source of truth)
                          │ ├────────> Redis        (cache, locks, rate limits)
                          │ └────────> outbox ──> RabbitMQ ──> workers (Python)
                          └ (signed URLs) ──> Cloudflare R2  [milestone 3]
metadata-, audio-, transcription-, scenes-, visual-, highlights-, rendering-worker (Python)  [phases 5-9, see docs/PIPELINE.md]
workers later: highlights, rendering [phases 8-9]
```

## Boundaries

- The API never runs expensive AI/video work inside a request. It records state and an `outbox_events`
  row in one transaction; the outbox relay publishes to RabbitMQ after commit.
- Redis is never the source of truth. PostgreSQL holds business data and job state.
- Workers are independently deployable; each stage has its own queue so rendering, transcription and
  metadata jobs scale separately.

## Messaging (implemented)

Defined in `apps/api/src/common/queues/topology.ts`, one set per stage in `QUEUE_STAGES`:

| Resource | Purpose |
| --- | --- |
| `clipo.jobs` exchange → `clipo.<stage>` | Durable work queue (dead-letters to `clipo.dlx`) |
| `clipo.retry` exchange → `clipo.<stage>.retry` | TTL queue (30 s) that returns messages to `clipo.jobs` |
| `clipo.dlx` exchange → `clipo.<stage>.dead` | Parked messages for inspection and replay |

Delivery is at-least-once. Every message carries a stable `messageId` (the outbox row id); consumers must
be idempotent.

Retries are **delayed outbox events** (durable in PostgreSQL), not the TTL retry queues; those queues exist in the topology but the
pipeline does not use them yet. The dead-letter queues receive only malformed messages. See `docs/PIPELINE.md`.

## Job state machine

`PENDING → QUEUED → PROCESSING → COMPLETED`, with `PROCESSING → RETRYING → QUEUED`, `PROCESSING → FAILED`,
and `CANCELLED` from any non-terminal state. The legal transitions are encoded once in
`packages/shared-types` (`canTransition`). `processing_jobs` follows it; the pipeline (`docs/PIPELINE.md`) adds fencing by worker and attempt.

## API conventions

- Versioned under `/api/v1`; probes at `/health/live` and `/health/ready` (outside versioning and rate limits).
- Success: `{ data, meta? }`. Error: `{ error: { code, message, details?, requestId } }`.
- Every response carries `X-Request-Id`, echoed from Nginx/clients when well-formed.
- Input is validated with Zod (`validate()` middleware); 5xx messages are generic and never leak internals.
