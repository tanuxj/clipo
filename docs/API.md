# API

Base path `/api/v1`. JSON in and out. Health probes live outside versioning at `/health/live` and `/health/ready`.

## Conventions

- **Success:** `{ "data": ... }` (status 200/201) or an empty body (204).
- **Error:** `{ "error": { "code", "message", "details?", "requestId" } }`. Every response carries `X-Request-Id`.
- **Validation errors:** `422 VALIDATION_ERROR`, `details` is a list of `{ in, path, message }`.
- **Rate limits:** `429 RATE_LIMITED`. Credential endpoints allow 10 requests/minute/IP; the rest 300/minute/IP.

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `BAD_REQUEST`, `INVALID_JSON` | Malformed request |
| 401 | `UNAUTHORIZED` | No/invalid/expired session |
| 403 | `FORBIDDEN`, `CSRF_INVALID` | Authenticated but not allowed |
| 404 | `NOT_FOUND` | Missing, **or not yours** (workspaces never reveal existence to non-members) |
| 409 | `CONFLICT` | e.g. email already registered |
| 422 | `VALIDATION_ERROR` | Body/params failed validation |

## Authentication model

Sessions use cookies; tokens are never returned in response bodies.

| Cookie | Flags | Purpose |
| --- | --- | --- |
| `clipo_at` | HttpOnly, SameSite=Lax, Path=/ | Access JWT (HS256), 15 min. Valid only while its session row is unrevoked and the user is `ACTIVE`. |
| `clipo_rt` | HttpOnly, SameSite=Lax, Path=/api/v1/auth | Opaque refresh token (256-bit, stored as SHA-256), 30 days, **rotated on every refresh**. |
| `clipo_csrf` | readable by JS, SameSite=Lax | Double-submit CSRF token. |

**CSRF:** any `POST/PUT/PATCH/DELETE` that carries an auth cookie must send header `X-CSRF-Token` equal to the
`clipo_csrf` cookie, otherwise `403 CSRF_INVALID`. Requests with no auth cookies (login, register) are exempt.

**Refresh-token reuse detection:** presenting an already-rotated refresh token revokes the entire token family
(every device in that chain). A replay within 10 s of rotation is rejected without revoking, to tolerate
two tabs refreshing at once.

## Endpoints

### Auth (`/auth`)

| Method & path | Auth | Body | Result |
| --- | --- | --- | --- |
| `POST /auth/register` | none | `{ name, email, password }` (password 10-128 chars) | `201` `{ user, workspaces }` + cookies. Creates the user and a personal workspace where they are `OWNER`. `409` if the email exists (case-insensitive). |
| `POST /auth/login` | none | `{ email, password }` | `200` `{ user, workspaces }` + cookies. Unknown email, wrong password and disabled accounts all return the same `401`. |
| `POST /auth/refresh` | refresh cookie + CSRF | none | `200` `{ user, workspaces }` + rotated cookies; `401` clears cookies. |
| `POST /auth/logout` | refresh cookie + CSRF | none | `204`. Revokes the token family. Idempotent. |
| `GET /auth/me` | access cookie | none | `200` `{ user, workspaces }`. |

Passwords are hashed with Argon2id. Unknown-email logins still run a hash so response time doesn't reveal which emails exist.

### Workspaces (`/workspaces`) - all require an access cookie

Roles rank `VIEWER < EDITOR < ADMIN < OWNER`. The workspace id in a URL is only a lookup key: membership and
role are always loaded server-side for the authenticated user.

| Method & path | Min role | Notes |
| --- | --- | --- |
| `GET /workspaces` | member | Only the caller's workspaces, each with their role. |
| `POST /workspaces` | any user | `{ name }`; caller becomes `OWNER`. |
| `GET /workspaces/:workspaceId` | VIEWER | `404` for non-members. |
| `PATCH /workspaces/:workspaceId` | ADMIN | `{ name }`. |
| `GET /workspaces/:workspaceId/members` | VIEWER | `[{ userId, name, email, role, joinedAt }]`. |
| `PATCH /workspaces/:workspaceId/members/:userId` | ADMIN | `{ role: ADMIN|EDITOR|VIEWER }`. Never `OWNER`. You can't change your own role or the owner's. An ADMIN can't grant ADMIN or alter another ADMIN. |
| `DELETE /workspaces/:workspaceId/members/:userId` | VIEWER | Any member may leave (`userId` = self). Removing others needs a strictly higher rank. The owner can never be removed. |

### Projects (`/workspaces/:workspaceId/projects`)

| Method & path | Min role | Notes |
| --- | --- | --- |
| `GET /projects?page&pageSize&q` | VIEWER | Paginated (`pageSize` 1-100, default 20). `q` is a case-insensitive name search; `%` and `_` match literally. Each project has `videoCount` (uploaded videos only). |
| `POST /projects` | EDITOR | `{ name, description? }` |
| `GET /projects/:projectId` | VIEWER | `404` if it is not in this workspace. |
| `PATCH /projects/:projectId` | EDITOR | `{ name?, description? }` (empty description clears it). |
| `DELETE /projects/:projectId` | ADMIN | Deletes the project, its videos and every stored object. `503` if storage is unavailable, with nothing changed. |

### Videos (`/workspaces/:workspaceId/videos`)

| Method & path | Min role | Notes |
| --- | --- | --- |
| `GET /videos?page&pageSize&projectId&status&q` | VIEWER | `status`: `UPLOADING`, `UPLOADED`, `FAILED`, `CANCELLED`. |
| `GET /videos/:videoId` | VIEWER | |
| `GET /videos/:videoId/download-url?inline=true` | VIEWER | `{ url, expiresInSeconds }`: a short-lived signed URL. `409 VIDEO_NOT_READY` unless `UPLOADED`. |
| `DELETE /videos/:videoId` | EDITOR | Cancels an in-progress upload, removes derived audio and held quota, deletes the stored object, then the row. |
| `GET /videos/:videoId/processing` | VIEWER | Pipeline state: `status`, `progress` (0-100), `run`, `error` (`code`, `message`, `stage`, `retryable`), per-stage status/progress/attempt, `metadata` (probe result), `audio` chunks and the recent `events`. |
| `POST /videos/:videoId/processing/cancel` | EDITOR | Stops a queued or running video. `409` if it is not being processed. Held quota is released and partial audio removed. |
| `POST /videos/:videoId/processing/retry` | EDITOR | Starts a new run for a `FAILED`, `CANCELLED` or `NOT_STARTED` video. `402` without an active plan, `409` if running or already `READY`. |

| `GET /videos/:videoId/scenes?offset&limit` | VIEWER | `{ summary, scenes[{ index, start, end, frames[{ id, kind, timestamp, width, height, url, faces[{x,y,w,h}], sharpness, brightness, selected, analysis, analysisError }] }], nextOffset }`; `limit` 1-500 (default 100). `url` is a short-lived signed thumbnail link. `analysis` is the validated structure from a vision model, or null. `404` until the scene stage has run. |
| `GET /videos/:videoId/highlights` | VIEWER | `{ summary, highlights[{ id, rank, startSeconds, endSeconds, durationSeconds, title, hook, summary, category, excerpt, score, dimensions[{ dimension, score \| null, weight, reason }], status }] }`, best first. `summary` has `candidateCount`, `selectedCount`, `scoringVersion`, `model`, `sectionCount`, `failedSectionCount`, `proposedCount`, `rejected` (reason -> count) and `note` (why there are fewer than three, or null). `score` is a prioritisation aid, not a prediction. `404` until the highlight stage has run. |
| `PATCH /videos/:videoId/highlights/:highlightId` | EDITOR | `{ status: 'SELECTED' \| 'DISMISSED' \| 'SUGGESTED' }` -> the updated highlight. `404` for an id in another workspace or video. |
| `GET /videos/:videoId/transcript?offset&limit` | VIEWER | Summary (`language`, `wordCount`, `speakerLabels`, `speakerCount`, `provider`, `model`) and a page of segments (`start`, `end`, `speaker`, `text`, `words[{t,s,e,c}]`, times in seconds on the video's own timeline); `limit` 1-500 (default 200); `nextOffset` is null on the last page. `404` until the transcript exists. |
| `GET /videos/:videoId/transcript/export?format=txt\|srt\|vtt` | VIEWER | A download (`Content-Disposition: attachment`). `404` until the transcript exists. |

Processing DTOs also carry `scenes` and `highlights` (summaries) once those stages have run. Video objects also carry `processingStatus`, `processingProgress`, `processingError` and `durationSeconds`.

### Clips (`/workspaces/:workspaceId/clips`)

| Endpoint | Role | Notes |
| --- | --- | --- |
| `POST /clips` | EDITOR | `{ videoId, highlightId \| (startSeconds, endSeconds), title?, aspect = '9:16', fit = 'fill', centerX = null, captions = {enabled, preset, position}, render = true }` -> `201` the clip. The video must be READY; length 3-180 s; `422 INVALID_RANGE`, `404` for a video/highlight of another workspace, `429` beyond the per-workspace render cap, `503 RENDERING_DISABLED` when `render` is requested and the server has rendering off. Captions are built from the transcript. |
| `GET /clips?videoId&projectId&page&pageSize` | VIEWER | `Page<ClipDto>`, newest first. |
| `GET /clips/:clipId` | VIEWER | `ClipDto`: range, shape, framing, caption settings and `cues`, `status`, `progress`, `warnings` (`no_face_data`, `faces_spread`, `no_captions_available`), `error`, and `output` (size, width, height, duration) when a verified file exists - even while a newer render runs or after it failed. |
| `PATCH /clips/:clipId` | EDITOR | Any of `title`, `aspect`, `fit`, `centerX`, `captions`, `cues[{start,end,text}]`. Applies to the next render; the current file is untouched. `422 INVALID_CAPTIONS` for overlapping/out-of-range lines. The range is not editable yet. |
| `POST /clips/:clipId/render` | EDITOR | Queues a render (also a re-render). `409` if one is already running. |
| `POST /clips/:clipId/cancel` | EDITOR | Cancels a queued/running render; a clip with a verified output returns to COMPLETED with it. |
| `DELETE /clips/:clipId` | EDITOR | Removes the files, then the row. `204`. |
| `GET /clips/:clipId/download-url?inline` | VIEWER | Short-lived signed URL; `409 CLIP_NOT_READY` until a render has been verified. |
| `GET /clips/:clipId/captions/export?format=srt\|vtt` | VIEWER | The caption lines as a file; `404 NO_CAPTIONS` when there are none. |

### Render protocol (`/internal/v1/renders`, not under `/api`, bearer `INTERNAL_API_TOKEN`)

Same shape as the job protocol with the clip id as the job id: `POST /:id/start {workerId}` -> `{action:'run', input:{inputUrl, uploadUrl, startSeconds, durationSeconds, width, height, mode, centerX, subtitles}}` or `{action:'skip', reason}`;
`POST /:id/progress`; `POST /:id/complete {workerId, attempt, result:{sizeBytes, width, height, durationSeconds}}` (the API verifies the stored object before accepting); `POST /:id/fail {workerId, attempt, code, message, retryable}`. `409 JOB_NOT_ACTIVE` when the worker no longer owns the render.

### Uploads (`/workspaces/:workspaceId/uploads`) - all require EDITOR

See `docs/STORAGE.md` for the full flow.

| Method & path | Notes |
| --- | --- |
| `POST /uploads` | `{ projectId, fileName, sizeBytes, contentType? }` -> `201` upload session (`mode` `SINGLE` or `MULTIPART`, `partSize`, `partCount`, `expiresAt`). Errors: `422 UNSUPPORTED_FILE_TYPE`, `422 FILE_TOO_SMALL`, `413 FILE_TOO_LARGE`, `429 TOO_MANY_UPLOADS`, `404` unknown project. Allowed: mp4, mov, m4v, mkv, webm. |
| `GET /uploads?projectId` | In-progress uploads (used to offer "resume"). |
| `GET /uploads/:uploadId` | Session plus `uploadedParts` already stored. |
| `POST /uploads/:uploadId/urls` | `{ partNumbers? }` (1-100, required for multipart) -> presigned URL(s) and the headers the browser must send. `409` if not in progress, `410 UPLOAD_EXPIRED`. |
| `POST /uploads/:uploadId/complete` | Verifies size and file signature. `200` video; `422 UPLOAD_INCOMPLETE` (missing/wrong-size parts, retryable); `409 UPLOAD_NOT_FOUND` (bytes not there yet, retryable); `422 UPLOAD_REJECTED` (terminal: the object is deleted). Idempotent. |
| `POST /uploads/:uploadId/abort` | `204`. Idempotent. |

### Worker protocol (`/internal/v1/jobs`, not under `/api`)

Used only by the Python workers; authenticated with `Authorization: Bearer $INTERNAL_API_TOKEN`, no cookies or CSRF, and never
forwarded by the public proxy. Not mounted when `INTERNAL_API_TOKEN` is unset. Full semantics in `docs/PIPELINE.md`.

| Method & path | Body | Returns |
| --- | --- | --- |
| `POST /:jobId/start` | `{ workerId }` | `{ action: 'run', attempt, input }` or `{ action: 'skip', reason }` |
| `POST /:jobId/progress` | `{ workerId, attempt, progress }` | `{ continue }`; `false` means stop (cancelled or taken over) |
| `POST /:jobId/frame-urls` | `{ workerId, attempt, count }` | `{ urls[{ index, uploadUrl }] }`; scene stage only; `count` up to `SCENES_MAX_FRAMES`. |
| `POST /:jobId/frames/:frameId/analysis` | `{ workerId, attempt, provider, model, analysis \| null, error? }` | `{ stored }`; visual stage only, selected frames only. `422 INVALID_ANALYSIS` if the structure does not validate. |
| `POST /:jobId/windows/:index` | `{ workerId, attempt, provider, model, proposals[], error? }` | `{ stored }`; highlights stage only. Idempotent per window (a later answer replaces a recorded failure). `404` for a window that does not exist, `422 INVALID_WINDOW` for an oversized answer. |
| `POST /:jobId/chunks/:index` | `{ workerId, attempt, provider, model, languageCode, languageProbability, audioDurationSeconds, words[{t,s,e,c,k?,sp?}] }` | `{ stored }`; transcription stage only. Idempotent per chunk. `422 INVALID_TRANSCRIPT` for words the audio cannot contain. |
| `POST /:jobId/complete` | `{ workerId, attempt, result }` | `{ status }`; `409 JOB_NOT_ACTIVE` if the worker no longer holds the attempt |
| `POST /:jobId/fail` | `{ workerId, attempt, code, message, retryable }` | `{ retry, delayMs? }` |

### Billing (see `docs/BILLING.md`)

| Method & path | Min role | Notes |
| --- | --- | --- |
| `GET /billing/plans` | none | Public catalogue: Basic, Pro, Agency, monthly and yearly prices, limits, and whether each price can be purchased yet. |
| `GET /workspaces/:ws/billing` | VIEWER | Plan, subscription status/period, `entitled`, usage vs limits, `checkoutPending`, `configured`. |
| `POST /workspaces/:ws/billing/checkout` | ADMIN | `{ planCode, interval }` -> `201 { checkoutUrl }`. Does **not** activate anything. `409` if already subscribed, `409 PLAN_UNAVAILABLE`, `503 BILLING_NOT_CONFIGURED`. |
| `POST /workspaces/:ws/billing/change-plan` | ADMIN | `{ planCode, interval }` -> `202`. Takes effect when the provider confirms by webhook. `409 PLAN_LIMIT_EXCEEDED`, `409 NO_CHANGE`. |
| `POST /workspaces/:ws/billing/cancel` / `resume` | ADMIN | Cancel at period end / take it back. |
| `POST /workspaces/:ws/billing/portal` | ADMIN | `{ url }` to the provider's customer portal. |
| `POST /workspaces/:ws/billing/refresh` | ADMIN | Reads the subscription from the provider (delayed webhook). |
| `GET /workspaces/:ws/billing/payments?page&pageSize` | ADMIN | Payment history. |
| `GET /workspaces/:ws/billing/payments/:paymentId/invoice` | ADMIN | Streams the invoice PDF for a succeeded payment. |
| `POST /webhooks/dodo` | signature | Provider webhook; raw body, Standard Webhooks signature. `200` ok/duplicate/needs-review, `400` bad signature, `500` retry. |

Quota errors share one shape: `402` with `code` `SUBSCRIPTION_REQUIRED` (details `reason`) or `QUOTA_EXCEEDED` (details `metric`, `limit`, `used`, ...).
Creating a project (`POST /projects`) and starting an upload (`POST /uploads`) now require an active plan and room within its limits.

Not built yet: invitations, password reset, email verification, profile edits, workspace deletion, ownership transfer.
