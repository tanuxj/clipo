# Processing pipeline

After an upload completes, a video is inspected (FFprobe), its audio extracted (FFmpeg), and optionally transcribed (ElevenLabs Scribe) by
Python workers, with live progress, retries and cancellation (phases 5-6). Later phases (scenes, highlights, rendering)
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
the original. When transcription is on they carry a few seconds of overlap on each internal boundary (see stage 3); the ranges they *own* tile the
video with no gap and no overlap (a tail under 10 s is folded into the previous chunk). Each chunk is verified
(`ffprobe` duration within 1%) before upload, so a silently truncated chunk can never lose speech. How overlap is resolved is described under stage 3.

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

## Stage 3: transcription (phase 6)

Off by default (`TRANSCRIPTION_ENABLED=false`): a video is then READY after audio extraction, as in phase 5. With it on, audio completion
queues a `transcription` job and the video is READY only once the transcript exists. **ElevenLabs Scribe** is the provider
(`POST /v1/speech-to-text`, model `scribe_v2` by default), behind a small interface (`apps/ai-service/app/transcription/provider.py`: "give
me the words in this file"), so another provider is one class, not a pipeline change.

```
transcription-worker (the ONLY process holding ELEVENLABS_API_KEY)
  start -> input.chunks[{ index, startSeconds, durationSeconds, downloadUrl | null, done }]
  for each chunk not already done:  download FLAC -> Scribe -> POST /jobs/:id/chunks/:index  (saved immediately)
  complete {}  ->  API merges every chunk, applies offsets, builds segments, settles quota, video READY
```

**Why per-chunk saving.** The provider bills per audio minute. A chunk is stored the moment it is transcribed, and a retried job gets
`done: true` (and no download URL) for stored chunks, so an outage half way through costs only the unfinished chunks. Verified: with a
provider that fails 6 times after the first chunk, each chunk was billed exactly once.

**Chunk boundaries: overlap and ownership.** A boundary can cut a word. Each chunk's audio is padded by `AUDIO_CHUNK_OVERLAP_SECONDS` (default 4) on both sides
of an internal boundary, and each chunk *owns* an exact range (`owned_start_seconds` / `owned_end_seconds`, tiling the video). The merge keeps a word only from
the chunk whose owned range contains its **midpoint**, so a word in the overlap is kept once and a word straddling a boundary is kept whole. Verified on real
extracted audio: a 150 s video in three chunks gave exactly 150 words at exactly 0..149 s, none doubled or missing at either boundary.

**Timestamps.** The worker sends times relative to its chunk; the API adds the chunk's true start (which it computed), so a worker cannot shift the timeline.
Words without usable times are dropped, never invented; the API also rejects words outside the chunk's audio, out of order, or with bad confidence.

**Speaker labels are conditional.** Each provider call numbers speakers from scratch, so `speaker_0` in chunk 1 is not necessarily the same person as in chunk 2.
Labels (`Speaker 1`, ...) are therefore exposed **only when the whole video went out as a single chunk** (up to `AUDIO_CHUNK_SECONDS`, default 20 min). For longer
videos every speaker is `null` and `summary.speakerLabels` is false: absent, not wrong. Raising `AUDIO_CHUNK_SECONDS` (max 3600) widens the single-chunk case.

**Storage.** `transcripts` (summary), `transcript_segments` (one row per sentence-sized segment, words as JSONB: `t`, `s`, `e`, `c` confidence, `k: 'e'` for non-speech events like
laughter). Raw per-chunk rows (`transcript_chunks`) exist only until the merge. A video with no speech gets an empty transcript and is READY, not failed.

**Quota.** Processing minutes are still reserved after probing, and are now **settled when the transcript is committed** (and only after every chunk has arrived),
so a video whose transcription fails permanently costs the customer nothing.

**Failure codes added:** `PROVIDER_RATE_LIMITED` (retried in place, honouring `Retry-After` up to 60 s, then by the job), `PROVIDER_UNAVAILABLE` / `PROVIDER_UNREACHABLE` / `PROVIDER_TIMEOUT`
(retryable), `PROVIDER_AUTH` and `PROVIDER_QUOTA` (our account: fail at once, generic message to the user, details only in worker logs), `PROVIDER_REJECTED` (bad audio),
`DOWNLOAD_FAILED`, `TRANSCRIPT_REJECTED`, `CHUNKS_MISSING`.

**Exports.** `GET .../transcript/export?format=txt|srt|vtt`. SRT/VTT cues are split at word boundaries (max 6 s / 84 characters) using real word times; these are subtitles for people,
not the burned-in captions of phase 9.

### What is verified and what is not

Verified: everything above against a **stand-in** that speaks Scribe's documented request/response shape (offsets, overlap, merging, resume, retries, quota, UI).
**Never run against the real ElevenLabs API** (no key was available). Unknowns to check with a real key and a few real videos:

- Real accuracy, punctuation style, and whether `words[].text` carries punctuation the way the segmenter assumes.
- How a `429` is signalled in practice (the reference documents only the status), and the plan's concurrency limit (the docs describe `min(4, ceil(seconds / 480))`).
- Maximum audio duration per request (not documented for this endpoint; chunks are 20 min by default) and `scribe_v2` versus `scribe_v3`.
- Diarization quality and how many speakers it separates.
- **Privacy:** audio leaves our infrastructure for ElevenLabs. Zero-retention (`enable_logging=false`) is documented as enterprise-only; with a normal account their retention policy applies. Cover this in the privacy policy before launch.
- **Cost:** third-party pages quote roughly $0.20-0.22 per audio hour for Scribe. Overlap adds a few percent (4 s per boundary). Confirm on their pricing page.

To run it: set `ELEVENLABS_API_KEY`, set `TRANSCRIPTION_ENABLED=true` on the API, and start the worker:
`docker compose --profile apps --profile transcription up -d --build`.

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
| `TRANSCRIPTION_ENABLED` | false | Adds the transcription stage (needs the transcription worker and an ElevenLabs key) |
| `AUDIO_CHUNK_OVERLAP_SECONDS` | 4 | Padding each side of an internal chunk boundary (only used with transcription) |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_STT_MODEL`, `ELEVENLABS_BASE_URL`, `TRANSCRIBE_TIMEOUT_SECONDS` | none, `scribe_v2`, ElevenLabs, 600 | Worker only. Never given to the API or browser |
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
