# Database

PostgreSQL 16, Sequelize 6 models, Umzug-run migrations. UUID primary keys (`gen_random_uuid()`),
snake_case columns, `created_at`/`updated_at` on every table. Enums are `VARCHAR` + `CHECK` constraints
(easier to evolve than native PG enums).

## Migrations

```bash
pnpm db:migrate        # apply all pending
pnpm db:migrate:down   # revert the most recent
pnpm db:status
```

- Run by deploys, never at API start. A Postgres advisory lock serialises concurrent runners.
- Never use `sequelize.sync()` (and never `alter`/`force`) against a real database.
- In production images the compiled runner is `node dist/database/migrate.js up`.

## Current schema (milestone 1)

| Table | Notes |
| --- | --- |
| `users` | unique index on `lower(email)`; `status` in `ACTIVE`, `DISABLED` |
| `workspaces` | unique `slug`; `owner_id → users` (RESTRICT) |
| `workspace_members` | unique `(workspace_id, user_id)`; `role` in `OWNER`, `ADMIN`, `EDITOR`, `VIEWER`; cascades on workspace/user delete |
| `sessions` | one row per refresh token (`refresh_token_hash` unique, SHA-256), `family_id` for rotation-reuse detection |
| `outbox_events` | partial index on `available_at WHERE status = 'PENDING'`; `status` in `PENDING`, `PUBLISHED`, `FAILED` |

## Schema added in phase 3

| Table | Notes |
| --- | --- |
| `projects` | `workspace_id` (cascade), index `(workspace_id, created_at)`; `created_by` is nullable (`SET NULL` if the user is deleted) |
| `source_videos` | `workspace_id`, `project_id` (cascade); `size_bytes` BIGINT; `storage_key` unique (a key, never a URL); `status` in `UPLOADING`, `UPLOADED`, `FAILED`, `CANCELLED`; indexes on workspace+created, project, workspace+status |
| `video_uploads` | One per video (`source_video_id` unique, cascade); `mode` `SINGLE`/`MULTIPART`; provider `storage_upload_id`; `status` in `INITIATED`, `FINALIZING`, `COMPLETED`, `ABORTED`, `FAILED`; index `(status, expires_at)` for the cleanup job |

Upload status changes are atomic compare-and-set `UPDATE ... WHERE status IN (...) RETURNING id` statements, so concurrent
requests cannot both claim the same transition. Every repository query takes `workspace_id`; a record id alone never grants access.

## Schema added in phase 4 (billing)

| Table | Notes |
| --- | --- |
| `plans` | `code` unique (`basic`, `pro`, `agency`); limit columns, `NULL` = unlimited; retired plans (`active = false`) keep serving their subscribers |
| `plan_prices` | one row per plan and interval; integer `amount_minor` + `currency`; `provider_product_id` (unique, nullable until configured) |
| `subscriptions` | `provider_subscription_id` unique; `last_event_at` guards against out-of-order events; **partial unique index: one live subscription per workspace** |
| `payments` | `provider_payment_id` unique; `refunds` JSONB keyed by refund id so a refund is never counted twice; `refunded_minor` derived from it |
| `webhook_events` | unique `(provider, provider_event_id)`: the idempotency key; status `RECEIVED/PROCESSED/IGNORED/FAILED`; billing address stripped from `payload` |
| `checkout_sessions` | audit of started checkouts; fallback for linking a subscription that arrives without workspace metadata |
| `usage_reservations` | unique `(workspace_id, idempotency_key)`; integer quantities; `ACTIVE/SETTLED/RELEASED` |
| `usage_ledger` | append-only settled usage per period; unique `idempotency_key` (`settle:<reservation>`) |
| `audit_logs` | who did what (billing actions so far) |

## Schema added in phase 5 (processing)

| Table / change | Notes |
| --- | --- |
| `source_videos` (new columns) | `processing_status` (`NOT_STARTED/QUEUED/PROCESSING/READY/FAILED/CANCELLED`), `processing_run`, `processing_error_*` (code, message, stage, retryable), `usage_reservation_id` |
| `processing_jobs` | one row per video, stage and run; unique `(source_video_id, stage, run)`; `attempt` / `max_attempts`, `worker_id` + `attempt` fence worker calls, `heartbeat_at`, `input` (the audio chunk plan); partial index over in-flight jobs for the reconciler |
| `processing_events` | append-only log shown in the UI (queued, started, retrying, completed, failed, cancelled) |
| `video_metadata` | one row per video: the validated FFprobe result (raw tags are never stored) |
| `media_artifacts` | extracted audio chunks: key, exact `start_seconds` / `duration_seconds`, size, format; unique `(source_video_id, kind, run, chunk_index)` |


## Schema added in phase 6 (transcription)

| Table / change | Notes |
| --- | --- |
| `media_artifacts` (new columns) | `owned_start_seconds`, `owned_end_seconds`: the range a chunk is responsible for; audio padded with overlap starts earlier and ends later than this |
| `transcript_chunks` | one row per chunk as it is transcribed (`words` JSONB, language, `provider`, `model`); unique `(source_video_id, run, chunk_index)`; deleted after the merge, on cancel, on terminal failure and on retry |
| `transcripts` | one per video (unique `source_video_id`); language, word/segment counts, `speaker_labels` (true only for single-chunk videos), provider and model |
| `transcript_segments` | primary key `(transcript_id, idx)`; `speaker`, `start_seconds`, `end_seconds`, `text`, `words` JSONB; index on `(transcript_id, start_seconds)` for "what was said between t1 and t2" |


## Schema added in phase 7 (scenes and visual analysis)

| Table | Notes |
| --- | --- |
| `scenes` | one set per video (a new run replaces it); `idx`, `start_seconds`, `end_seconds`; unique `(source_video_id, idx)`; scenes tile `[0, duration]` |
| `video_frames` | `scene_id`, `kind` (`SCENE_KEY`/`SAMPLE`), `timestamp_seconds`, `storage_key` (unique), size, `sharpness`, `brightness`, `faces` JSONB (0-1 boxes), `selected` (chosen for analysis), `analysis` JSONB (validated), `analysis_error`, provider and model; partial index over selected frames |

## Schema added in phase 8 (highlights)

| Table | Notes |
| --- | --- |
| `highlight_windows` | what the model proposed for each transcript window, saved as each answer arrives (`proposals` JSONB, `error`); unique `(source_video_id, run, idx)`; a retry skips windows with no error |
| `highlight_results` | one row per video: scoring version, provider, model, section/failed-section/proposed counts, `rejected` JSONB (reason -> count) and the plain-language `note` |
| `highlight_candidates` | the validated, scored, ranked moments: `rank` (unique per video), `start_seconds`/`end_seconds`, `title`, `hook`, `summary`, `category`, `excerpt` (from the transcript), `score` (0-100), `dimensions` JSONB (per-dimension score, weight, reason), `status` (`SUGGESTED`/`SELECTED`/`DISMISSED`) |

Deleting a video cascades to all of these; its objects under `.../audio/{videoId}/` and `.../frames/{videoId}/` are removed from storage first.

## Schema added in phase 9 (clips)

| Table | Notes |
| --- | --- |
| `clips` | the clip and its render job in one row: `source_video_id`, optional `highlight_id`, `title`, `start_seconds`/`end_seconds`, `aspect`, `fit` (`fill`/`blur`), `center_x` (null = automatic), `captions` JSONB (enabled, preset, position), `cues` JSONB (lines with per-word times, clip-relative), `status`, `render_run`/`attempt`/`max_attempts`/`progress`/`worker_id`/`heartbeat_at`, `render_spec` (the framing chosen for the last render), `warnings`, `error_code`/`error_message`, and the verified output (`output_key`, size, width, height, duration) |

Deleting a video cascades to its clips; its files under `.../clips/{videoId}/` are removed from storage first. A deleted highlight leaves its clips (`highlight_id` becomes null).

## Rules for new tables

- Workspace-owned data carries `workspace_id` (indexed) and is only ever queried through a repository that
  enforces membership.
- Money is stored as integer minor units plus currency.
- Index foreign keys, status columns and common filters. Use JSONB only for genuinely flexible config.
