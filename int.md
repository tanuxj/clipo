# int.md – implementation notes, gaps and test status

Last updated: 2026-12-01 (Phase 6 – transcription)

## Implemented and verified

**Phase 1 - foundation**
- API boots against real Postgres, Redis and RabbitMQ; `/health/live` and `/health/ready` report real
  dependency status. Migrations apply, revert and re-apply cleanly. The outbox relays rows to RabbitMQ.
- The API Docker image was built and run (non-root, clean SIGTERM shutdown, compiled migration runner).

**Phase 2 - auth and workspaces (2026-11-30)**
- Jest: 54 tests, including 37 integration tests against a real `clipo_test` Postgres database: registration,
  login, generic credential errors, disabled accounts, CSRF, logout revocation, refresh rotation, replay
  inside/outside the grace window (family revocation), cross-workspace access (404 not 403), role hierarchy,
  member removal, owner protection.
- Real-browser run (Chrome via puppeteer-core, 17/17): register, dashboard guard and `?next=` redirect, open-redirect
  rejection, HttpOnly cookies invisible to JS, reload keeps the session, silent refresh after the access cookie is
  removed, logout, wrong-password message, settings page showing real members, no console errors.
  That script lives outside the repo (scratchpad); it should become a Playwright test (spec section 16).
- Bugs found by running it for real: models lost their associations when `initModels` ran twice; the CORS
  allow-list lacked `X-CSRF-Token`, which would have broken every authenticated POST from the browser in the
  cross-origin dev setup; migrations were recorded as `.ts` in dev and `.js` in prod.

**Phase 3 - projects and uploads (2026-11-30)**
- Jest: now 106 tests across 9 suites against real Postgres and a real S3-compatible store: storage adapter (14: presigned
  PUT from a plain `fetch`, tampered/expired/wrong-key signatures rejected, private objects return 403, multipart
  assembly order, list parts, abort, bulk delete), projects CRUD/roles/isolation, uploads (single and multipart,
  resume, rejection of wrong size / fake video / MKV-as-MP4, concurrent completes, abort, expiry cleanup, stale
  `FINALIZING` recovery, per-workspace cap, cross-tenant and role checks).
- Real-browser run (Chrome via puppeteer-core, 14/14, real ffmpeg-generated MP4s): create project, single and multipart
  upload with real byte progress (21 intermediate samples, 4%..99%, monotonic), downloaded bytes identical by sha-256,
  preview plays at 1280x720 through a signed URL, a text file renamed `.mp4` is rejected by the server, `.txt` refused
  client-side, cancel mid-upload, resume after leaving the page (only missing parts sent, result byte-identical),
  library filters/search, delete removes row and object, dashboard counts match the server, a second user gets "Project
  not found" and 404 on every probe, no page errors. The script is in the scratchpad, not the repo.
- Bugs found while building/running: `transitionUpload` first re-read the status instead of using the UPDATE result, which
  would have let two concurrent completes both win (fixed with `UPDATE ... RETURNING`); `complete()` could leave an upload
  stuck in `FINALIZING` after a storage outage (the claim is now always released); the browser's `beforeunload` guard
  blocks reloads mid-upload by design (the test now accepts it like a user would).
- Migration CLI no longer needs Redis/storage/auth settings (it fills inert placeholders), verified with only `DATABASE_URL`.

**Phase 4 - billing and usage (2026-12-01)**
- Jest: 201 tests / 14 suites (was 108). New: webhook endpoint (30: forged / tampered / unsigned / replayed-by-timestamp rejected before storing,
  activation only by verified webhook, unknown product, unlinkable workspace, open-checkout fallback and its ambiguity refusal, second live
  subscription, redelivery, out-of-order, payment-before-subscription retry, refunds idempotent, every lifecycle status, billing address stripped),
  Dodo adapter contract (13: exact checkout / change-plan / cancel / portal / invoice requests, SDK error mapping, status mapping, base URLs,
  `billing:check` comparison), billing API (25: public plans, checkout, change plan, cancel/resume, portal, refresh, payments, invoices, roles,
  tenant isolation, unconfigured provider), usage (15: quota, exactly-once settle, release, 6-way concurrent reserve admits exactly 3, period rollover,
  isolation), plan gating (8: no plan, on hold, grace, project and storage limits).
- Real-browser run (Chrome, 13/13): public pricing with yearly toggle, signup lands on Billing, locked create-project, Subscribe -> hosted checkout
  URL -> return page stays "waiting" (no activation), signed webhook flips it to Active by itself, usage meters, project creation unlocked, invoice PDF,
  plan change stays old until confirmed, two-step cancel/resume, payment failure locks new work but not data, login `?next=`, second user isolation.
  Ran against the in-memory Dodo stand-in (`PAYMENTS_MODE=fake`) with real signature verification. Script is in the scratchpad, not the repo.
- Production image rebuilt and run: migrations with only `DATABASE_URL`, fake provider refused in production, partial Dodo config boots with a warning
  (only configured plans purchasable), forged webhook -> 400.
- Bugs found by running it: models shared one mutable attribute object, which Sequelize mutates, so the audit log wrote to a column named for another
  model (only `audit_logs` used the models; fixed with per-attribute factories); `findPlanById` ignored retired plans so existing subscribers would have
  lost their plan data; the auth layout's guest guard raced the login/register redirect and always won (so the new post-signup Billing step AND `?next=`
  for any page but the dashboard were silently dropped: fixed with a shared redirect store); payment history did not refresh while waiting on a checkout.

**Phase 5 - ingestion pipeline (2026-12-01)**
- Jest: 249 tests (16 suites), 48 of them new for the pipeline against real Postgres and a real S3-compatible store, with the
  Python worker played by the test over the real `/internal` protocol: queued job and outbox event created in the upload's own
  transaction, token auth, happy path through both stages with real signed-URL uploads, multi-chunk plans, duplicate `start`
  (one claim wins), fencing (wrong worker, wrong attempt, replayed completion), retry with durable backoff and attempt budget, permanent
  failure, probe validation (no audio, no video, zero/too-long duration, malformed result), missing and wrong-size chunks, quota
  exceeded (and retry after upgrading), cancel (worker told to stop, quota released), retry as a new run, role and cross-workspace
  checks, reconciliation of a stalled worker and of a lost message, delete cleanup, and partial-audio cleanup on cancel/failure/retry.
- pytest: 74 tests inside the ai-service image with **real ffmpeg/ffprobe**: probe parsing (rotation, fps, cover art, bad durations, no
  raw tags kept, URL scrubbing), real probing of generated videos (silent, audio-only, truncated, garbage, hostile file name), chunk
  extraction accuracy and verification, cancellation killing ffmpeg, and `process_job` against a fake API (every outcome reported once).
- **Real-stack run, 30/30** (`docker compose --profile apps`: nginx -> API -> RabbitMQ -> two worker containers -> RustFS), driven over
  HTTP: real FFprobe numbers on a generated video, FLAC objects verified in the bucket, 150 s video cut into exact 0/60/120 chunks,
  silent / truncated / garbage uploads failing permanently on the first attempt, user retry as run 2, 2 h video on Basic stopping with
  `QUOTA_EXCEEDED` and holding nothing, cancel of a running 2 h extraction killing ffmpeg and ending with an empty bucket, `docker kill`
  of the audio worker mid-job recovered by the reconciler (about 1 minute with `WORKER_STALL_SECONDS=30`), delete cleaning storage,
  and `/internal` not reachable through the public proxy.
- **Real-browser run, 7/7** through nginx on :8080: upload a real video and watch Queued -> Processing -> Ready, details panel with the real
  probe result and activity log, a silent video failing with a readable reason and a working Retry (run 2), cancelling a running 2 h video
  from the panel, no console errors.
- Bugs found by running it for real: cancelling left already-uploaded audio chunks in the bucket (fixed: cleanup on cancel, final failure and retry,
  plus a delayed sweep for a chunk in flight); the worker only noticed a cancel after a 1% progress change, which on a long video was several
  chunks late (fixed: progress calls also fire on a timer); the outbox module pulled the RabbitMQ client into every service that wrote an event,
  which Jest cannot load (split `enqueueOutboxEvent` out); a multipart upload test timed out only when run next to the new suite (Jest timeout raised to 30 s).

**Phase 6 - transcription with ElevenLabs Scribe (2026-12-01)** - built and verified against a STAND-IN, not the real service
- Jest: 316 tests (19 suites). New: the merge/segmentation/format logic on hand-made inputs (a perfect recogniser run over many duration/chunk/overlap
  combinations gives every word exactly once on the right timeline; words cut by a boundary stay whole; speaker labels refused across chunks; SRT/VTT rounding and
  escaping), and the whole stage through the real internal protocol (chain after audio, quota held until the transcript exists, download URLs that serve real bytes, resume skipping
  done chunks, idempotent re-submission, charging only when every chunk is in, terminal failure releasing quota and leaving nothing, invalid/out-of-order/foreign submissions
  refused, fencing, paging, three export formats, empty transcript, role and cross-workspace checks, delete cascade, and the transcription-off default).
- pytest: 123 tests in the image (49 new): the ElevenLabs provider against `httpx.MockTransport` (exact request fields and header, normalisation: spacing dropped, no invented
  timestamps, logprob to confidence, every error class: 429 with Retry-After honoured and capped, 5xx and network retried in place, 401/402/403 fail at once with a generic message that carries no vendor
  text, 4xx audio rejected, malformed JSON), and the stage handler (per-chunk saving, skipping done chunks without even downloading them, cancellation, rejected chunk, signed URLs never in error text).
- **Real-stack run, 23/23** (nginx -> API -> RabbitMQ -> three worker containers -> a local stand-in that speaks Scribe's documented shape): single-chunk video with speaker label; a 150 s video in three chunks gave
  exactly 150 words at exactly 0..149 s (no duplicate or gap at either overlap boundary) on REAL extracted audio; chunk lengths billed were 64/68/34 s; a provider outage after the first chunk recovered with each
  chunk billed exactly once (3 OK calls, 6 failures); 429s absorbed inside one attempt; an account error failed at once with a generic message and released quota, and a user Retry then produced the transcript; the API
  container holds no provider key; deleting a video removed the transcript; SRT/VTT/TXT downloads.
- **Real-browser run, 7/7** through nginx: Queued -> Processing -> Ready across three stages, transcript with summary and timestamped segments, clicking a time jumps the preview player there, download links work with the
  session cookie, an honest empty state for a video with no speech, no console errors.
- Bugs found by running it for real: the `migrate` compose service is a separate image from `api`, so rebuilding only `api` left a stale migrator that silently applied nothing and every upload then 500ed on a missing table
  (documented in `DEVELOPMENT.md`; `up --build` rebuilds both). In the design phase: settling quota before checking that every chunk had arrived would have charged for a job that was then retried and could still fail (charge now
  happens only after the completeness check); per-call speaker numbering would have mislabelled speakers across chunks (labels now exposed only for single-chunk videos).

## Not built yet

- **Invitations**, password reset, email verification, profile/password change, workspace deletion, ownership
  transfer. Invitations, reset and verification need Resend (not integrated). Until invitations exist, extra members
  can only be added directly in the database (the tests do this).
- Audit log for sensitive actions (`AuditLog` model not created).
- Session management UI (list/revoke devices); the API revokes sessions but exposes no list endpoint.
- Plans, quotas and limits on workspaces per user.
- Scenes, highlights, rendering, editor, publishing (phases 7+).
- **Real Cloudflare R2**: never exercised. Everything was run against a local S3-compatible container (RustFS). Follow
  "Going live with R2" in `docs/STORAGE.md` and record the result here.
- Orphan reconciliation between bucket and database; thumbnails (spec stage list; the `thumbnails` queue exists but nothing uses it),
  and URL import (SSRF-guarded) from the spec.
- Socket.IO/SSE realtime: Nginx route reserved, no server code. The UI polls every 2 s while something is processing.
- Sentry: backend init + scrubbing implemented but **untested with a real DSN**; web has no Sentry yet.
- `packages/api-contracts`, `packages/validation`, and the remaining `docs/*.md` from the spec layout.
- Playwright and failure-injection tests (RabbitMQ/Redis down, etc.).

- **Real Dodo**: nothing has run against Dodo's servers (no credentials). Run `pnpm billing:check`, then a test-mode purchase; record results here.
  Specific unknowns: whether checkout `metadata` reaches the subscription (a fallback and a review path exist), event ordering, and whether
  `subscription.updated` fires on a cancel flag change (cancel does not depend on it).
- Plan limits and prices are placeholders (spec example quotas; Basic = the spec's lowest tier; storage added). Dodo products must match them.
- Not enforceable yet because the features do not exist: export quality, brand kits, team members. Ingestion is the only caller of `UsageService.reserve` so far.
- Billing emails (payment failed, receipts, welcome) need Resend; Dodo sends its own receipts. No invoices stored locally (streamed from Dodo on demand).
- No admin screen for `webhook_events` marked `FAILED` ("needs review"); query the table. No automated reconciliation job for stuck or missing subscriptions.
- Dispute events (`dispute.*`) are recorded but not acted on. Trials, discount codes, add-ons, seat-based pricing and tax display are not handled.
- Webhook handler runs inline in the API process; fine at this volume, move behind the queue if processing ever gets slow.

## Known limitations / decisions to revisit

- **Transcription (phase 6) has never run against the real ElevenLabs API.** Request fields come from their API reference; the response shape and behaviour are from the same page. Unknown until a real key
  is used: accuracy and punctuation of `words[].text`, how a 429 looks in practice and the plan's concurrency limit, max audio duration (undocumented for this endpoint), `scribe_v2` versus `scribe_v3`, diarization quality.
  See `docs/PIPELINE.md` "What is verified and what is not". Off by default (`TRANSCRIPTION_ENABLED=false`).
- **Privacy:** audio is sent to ElevenLabs. Zero retention is documented as enterprise-only. This needs to be in the privacy policy and, for some customers, may rule the provider out.
- **Speaker labels exist only for single-chunk videos** (up to `AUDIO_CHUNK_SECONDS`, default 20 min), because the provider numbers speakers per call. Stitching speakers across chunks (voice matching) is not built.
- Overlap costs a few percent extra audio (4 s per internal boundary) and is only applied when transcription is on.
- The transcription worker reads each chunk fully into memory (bounded by the chunk length) and processes chunks one after another; no parallel chunk calls.
- Audio chunks are kept after transcription (re-transcribing or later stages may want them). They are deleted with the video; no retention policy yet.
- Transcript text is not editable and has no search yet (phase 10 editor).

- **Pipeline (phase 5)** - see `docs/PIPELINE.md` "Known limits". The ones that matter most:
  - Signed URLs given to workers last 1 hour and all chunk upload URLs are issued when the audio job starts. A job running past an hour would
    fail its late uploads and retry. **Not measured on a multi-hour source**; the longest run was a 2 h video that was cancelled early, and a 10-minute one that finished.
  - Retry restarts from the first stage (no stage-level resume).
  - Usage is settled after audio extraction, so ingestion consumes the processing minutes. Phase 6+ must decide whether to extend or add reservations.
  - The reconciler and outbox relay run inside the API process; move both to a scheduler worker before running several API instances.
  - Dead-letter queues receive only malformed messages and there is no replay tool. Failed jobs live in `processing_jobs` (and can be retried by the user).
  - The web image bakes `NEXT_PUBLIC_API_URL` in at build time; the compose stack needs `/api/v1` and bucket CORS for the :8080 origin (see `DEVELOPMENT.md`).
  - Worker images were built and run locally; CI runs the Python tests with ffmpeg installed but has not run since this change.

- **Auth cost per request:** every authenticated request does one indexed query (session live and user active)
  in addition to verifying the JWT. That is what makes revocation immediate; cache it in Redis if it ever shows up in profiles.
- **Account enumeration:** `register` returns 409 for an existing email (standard UX trade-off). Login and refresh do not leak.
- **Dev cookies across ports:** web (:3000) and API (:4000) are same-site on localhost so cookies work, and the web app reads
  `clipo_csrf` from `document.cookie`. In production they share an origin behind Nginx.
- **Rate limiting** is Redis-backed and fails open if Redis is down. Credential endpoints: 10/min/IP, which also counts
  successful requests (tight for shared NATs/offices; revisit per-account limits).
- **Browser tests of uploads depend on bucket CORS** (`pnpm storage:setup`). A missing CORS rule shows up as a generic network error in the tray.
- **Docker:** the api, web and worker images and the full Nginx stack were built and run locally during phase 5 (30/30 API checks and 7/7 browser steps through :8080). CI builds the images but has not run since.
- **Windows:** `next build` standalone output is opt-in (`NEXT_OUTPUT=standalone`, set in the web Dockerfile) because
  tracing creates symlinks that Windows blocks without Developer Mode. Local Postgres uses port 5436 because 5432 is reserved here.
- **Versions:** TypeScript pinned to 5.9 (7.x breaks ts-jest/typescript-eslint); jose pinned to 5 (CommonJS). Zod 4,
  Express 5, Sentry SDK 11 and ESLint 10 are what `pnpm add` resolved.
- The outbox relay runs inside the API process (`OUTBOX_PUBLISHER_ENABLED`); move it to the scheduler worker before scaling out.
