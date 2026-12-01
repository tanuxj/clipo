# Processing pipeline

Phase 5 covers ingestion: after an upload completes, a video is inspected (FFprobe) and its audio extracted (FFmpeg) by
Python workers, with live progress, retries and cancellation. Later phases (transcription, scenes, highlights, rendering)
add stages to the same machinery.

## Flow

```
Browser ─ POST /uploads/:id/complete ─> API
                                         │  ONE transaction: upload COMPLETED, video UPLOADED,
                                         │  run 1 + metadata job QUEUED, outbox event
                                         v
                         outbox relay ─> RabbitMQ  clipo.metadata ─> metadata-worker (Python)
                                                                       │ POST /internal/v1/jobs/:id/start      -> run | skip
                                                                       │ ffprobe <signed GET url>              (no download)
                                                                       │ POST .../progress  (heartbeat)        -> continue | stop
                                                                       │ POST .../complete {probe}
                                         API: validate, reserve quota, store metadata,
                                              audio job QUEUED + outbox event
                                         v
                                      clipo.audio ─> audio-worker
                                                                       │ for each chunk: ffmpeg -> verify -> PUT <signed url>
                                                                       │ POST .../complete {chunks}
                                         API: HEAD every chunk, settle quota, store artifacts, video READY
```

PostgreSQL is the source of truth. A RabbitMQ message only says "look at job X"; whether to run it, and with what input,
is answered by the API at `start`. So a duplicate, late or replayed message is harmless.

## Guarantees

| Concern | How |
| --- | --- |
| No lost work | Job row + outbox event commit with the upload in one transaction. |
| Duplicate delivery | `start` is an atomic claim (`QUEUED/RETRYING -> PROCESSING`); the loser gets `skip` and acks. |
| Stale or crashed workers | Every worker call is fenced by `(workerId, attempt)`. A result from a replaced worker is refused with `409 JOB_NOT_ACTIVE`. |
| Crash mid-job | Workers heartbeat (progress calls). The API's reconciler treats a job silent for `WORKER_STALL_SECONDS` as a failed attempt and retries it. |
| Retries | Transient failures retry with backoff (15 s, 30 s, 60 s... max 10 min) up to `PROCESSING_MAX_ATTEMPTS`. The retry is a *delayed outbox event*, so it survives restarts. |
| Permanent failures | Corrupt/unsupported media fails on the first attempt with an actionable message, and does not burn retries. |
| Never trust the worker | The API re-validates the probe (audio present, video present, duration, max length) and HEADs every audio chunk for existence and size before marking anything ready. |
| Cancellation | `POST .../processing/cancel` marks jobs cancelled; the worker learns at its next progress call (within ~3 s), kills ffmpeg and stops. |
| Quota | Processing time is reserved once the real duration is known, settled when audio extraction finishes, released on failure/cancel/delete. See `docs/BILLING.md`. |
| Least privilege | Workers hold **no database or storage credentials**. Storage access is via signed URLs from the API (`StorageProvider.getWorkerUrl`, internal endpoint). |
| Secrets in logs | URLs are scrubbed from ffprobe/ffmpeg output before it reaches logs, errors or the UI. |
| Cleanup | Partial audio is removed on cancel and final failure, cleared on retry, and removed with the video. |

## Stages

| Stage | Queue | Worker | Output |
| --- | --- | --- | --- |
| `metadata` | `clipo.metadata` | `metadata-worker` (light, concurrency 4) | `video_metadata` row: duration, container, dimensions (as a viewer sees them, rotation applied), fps, bitrate, codecs, audio details, stream summary |
| `audio` | `clipo.audio` | `audio-worker` (CPU-bound, concurrency 2) | FLAC, 16 kHz mono, in chunks of at most `AUDIO_CHUNK_SECONDS` (default 20 min); `media_artifacts` rows with exact offsets |

Audio chunks are cut with `-ss` before `-i` and re-encoded, so a chunk's `start_seconds` is the true position of its first sample in
the original. Chunks never overlap and leave no gaps (a tail under 10 s is folded into the previous chunk). Each chunk is verified
(`ffprobe` duration within 1%) before upload, so a silently truncated chunk can never lose speech. Overlap handling at chunk
boundaries is a transcription (phase 6) concern; the offsets are what it needs.

Object keys: `workspaces/{ws}/projects/{p}/audio/{videoId}/run-{run}/chunk-0000.flac`.

## Failure codes shown to users

| Code | Meaning | Retry button helps? |
| --- | --- | --- |
| `NO_AUDIO` | No audio track | No |
| `NO_VIDEO` | No video stream (e.g. an audio-only file) | No |
| `CORRUPT_MEDIA`, `DURATION_INVALID` | Damaged or unreadable | No |
| `VIDEO_TOO_LONG` | Longer than `MAX_VIDEO_DURATION_SECONDS` (default 4 h) | No |
| `QUOTA_EXCEEDED` | Not enough processing time left on the plan | Yes, after upgrading or renewal |
| `SUBSCRIPTION_REQUIRED` | No active plan when processing needed quota | Yes, after subscribing |
| `FFMPEG_FAILED`, `PROBE_FAILED`, `SOURCE_UNAVAILABLE`, `UPLOAD_FAILED`, `WORKER_STALLED`, `ARTIFACT_MISSING`, `AUDIO_TRUNCATED` | Transient or worker-side; auto-retried first | Yes |

## User actions and API

See `docs/API.md` for the endpoints. **Retry starts a new run from the first stage** (there is no stage-level resume yet); the probe
is cheap and the audio is idempotent per run. Cancelled and failed runs stay in `processing_jobs` for history.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `INTERNAL_API_TOKEN` | none | Shared secret for `/internal/v1`. >= 32 chars, not a placeholder in production. Unset = routes not mounted and uploads wait in the queue (the API logs a warning). |
| `PROCESSING_MAX_ATTEMPTS` | 3 | Tries per stage |
| `WORKER_STALL_SECONDS` | 300 | Silence before a worker is presumed dead |
| `MAX_VIDEO_DURATION_SECONDS` | 14400 | |
| `AUDIO_CHUNK_SECONDS` | 1200 | 60-3600 |
| `PROCESSING_RECONCILER_ENABLED` | true | Runs in the API process every 60 s; move to the scheduler worker before scaling out |
| `WORKER_CONCURRENCY`, `HEARTBEAT_SECONDS`, `PROBE_TIMEOUT_SECONDS`, `FFMPEG_TIMEOUT_FACTOR`, `SHUTDOWN_GRACE_SECONDS` | see `apps/ai-service/app/core/config.py` | Worker side |

## Running it

```bash
docker compose --profile apps up -d --build      # includes metadata-worker and audio-worker
# or workers on the host (needs ffmpeg on PATH):
cd apps/ai-service && pip install -r requirements.txt
INTERNAL_API_TOKEN=... python -m app.workers.main --stage metadata
INTERNAL_API_TOKEN=... python -m app.workers.main --stage audio
```

Worker containers are healthy while their consume loop touches `/tmp/clipo-worker-health` (checked every 15 s). On SIGTERM they stop
consuming and wait up to `SHUTDOWN_GRACE_SECONDS` for in-flight jobs; anything unfinished is redelivered and recovered by the reconciler.

## Dead-letter queues

`clipo.<stage>.dead` receives only **malformed messages** (not JSON, no valid `jobId`). Failed jobs do not go there: their state,
error and history live in `processing_jobs` / `processing_events`, and the user can retry them. There is no admin tool to replay the
dead-letter queues yet.

## Known limits

- **Progress is polled** (the UI refetches every 2 s while something is running), not pushed. Socket.IO/SSE is not built.
- **Signed URLs given to a worker last 1 hour** (the storage adapter caps expiry), and all chunk upload URLs are issued at `start`. A single
  audio job that runs longer than an hour would fail its late uploads and retry. Not measured on a multi-hour source; see `int.md`.
- The cleanup sweep 30 s after a cancel is an in-process timer; if the API restarts inside that window, a straggler chunk stays until the video
  is retried or deleted.
- Usage is settled after audio extraction, so ingestion is what consumes processing minutes in this phase. Later stages should decide whether they
  extend that reservation or add their own.
- Audio chunks are cut sequentially in one worker; parallel chunking is a possible speed-up.
