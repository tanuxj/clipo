# AI Video Repurposing SaaS --- Complete Product & Engineering Specification

> **Purpose:** Build a production-ready SaaS that turns long-form videos
> into engaging, editable, platform-ready short clips.
>
> **Product inspiration:** ScaleReach.ai may be used as a reference for
> the product category and broad workflow only. Do not copy its
> branding, assets, source code, or proprietary design.
>
> **Core requirement:** Build a working product---not just a landing
> page, static dashboard, or UI prototype. All primary workflows must
> connect to real backend services and persistent data.

------------------------------------------------------------------------

## 1. Product vision

The application lets a creator, podcaster, educator, marketer, or agency
upload or import a long video and automatically:

1.  Inspect the source video and extract its metadata.
2.  Transcribe speech with accurate timestamps and speaker information.
3.  Detect scenes and representative frames.
4.  Analyze transcript and selected visual context.
5.  Identify meaningful, self-contained highlight moments.
6.  Score and rank potential clips with explainable reasons.
7.  Generate vertical, square, or landscape clips.
8.  Reframe the video for the target aspect ratio.
9.  Add editable captions, branding, and thumbnails.
10. Let the user preview, edit, render, download, and eventually publish
    clips.

The product should make the process understandable to non-technical
creators while retaining enough control for agencies and advanced users.

### Product principles

-   Real functionality over decorative UI.
-   Clear processing status and honest progress.
-   Simple workflows; avoid overwhelming users with panels and settings.
-   Preserve original source media and make edits non-destructive.
-   Make AI suggestions explainable and editable.
-   Use durable jobs and retryable processing stages.
-   Enforce workspace-level data isolation.
-   Never claim that a clip is guaranteed to go viral.
-   Keep provider integrations replaceable.

------------------------------------------------------------------------

## 2. Required technology stack

Use this stack consistently. Do not silently replace the database, ORM,
payment provider, or queue.

  Area               Required technology
  ------------------ ------------------------------------------------
  Monorepo           pnpm workspaces
  Frontend           Next.js, React, TypeScript, App Router
  UI                 Tailwind CSS, shadcn/ui
  Frontend data      TanStack Query
  Client state       Zustand
  Forms              React Hook Form + Zod
  Main API           Node.js, Express, TypeScript
  Database           PostgreSQL
  ORM                Sequelize
  Schema changes     Sequelize migrations and seeders
  AI service         Python, FastAPI, Pydantic
  Video processing   FFmpeg, FFprobe
  Computer vision    OpenCV, PySceneDetect
  Transcription      Deepgram
  LLM / vision       OpenAI and/or Gemini through provider adapters
  Object storage     Cloudflare R2, S3-compatible AWS SDK
  Background queue   RabbitMQ
  Cache / locks      Redis
  Payments           Dodo Payments only
  Email              Resend
  Monitoring         Sentry
  Realtime updates   Socket.IO or WebSockets
  Containers         Docker, Docker Compose
  Reverse proxy      Nginx
  CI/CD              GitHub Actions
  Node tests         Jest, Supertest
  Python tests       Pytest
  Browser tests      Playwright

### Absolute database and payment constraints

-   Use PostgreSQL with Sequelize.
-   Do **not** use Prisma in any form.
-   Do not add `schema.prisma`, Prisma Client, Prisma migrations, or
    Prisma dependencies.
-   Use Sequelize models, associations, repositories, migrations, and
    seeders.
-   Use Dodo Payments only. Do not add Stripe, Razorpay, or another
    payment processor.
-   Do not use `sequelize.sync({ alter: true })` or `force: true` in
    production.

------------------------------------------------------------------------

## 3. Monorepo folder structure

Create a maintainable monorepo with clear ownership between frontend,
API, AI processing, shared contracts, and infrastructure.

``` text
video-saas/
├── apps/
│   ├── web/
│   │   ├── public/
│   │   └── src/
│   │       ├── app/
│   │       │   ├── (marketing)/
│   │       │   │   ├── page.tsx
│   │       │   │   ├── features/
│   │       │   │   ├── pricing/
│   │       │   │   ├── how-it-works/
│   │       │   │   ├── use-cases/
│   │       │   │   ├── integrations/
│   │       │   │   └── faq/
│   │       │   ├── (auth)/
│   │       │   │   ├── login/
│   │       │   │   ├── register/
│   │       │   │   ├── forgot-password/
│   │       │   │   └── reset-password/
│   │       │   ├── (dashboard)/
│   │       │   │   ├── dashboard/
│   │       │   │   ├── projects/
│   │       │   │   ├── videos/
│   │       │   │   ├── clips/
│   │       │   │   ├── editor/
│   │       │   │   ├── processing/
│   │       │   │   ├── publishing/
│   │       │   │   ├── analytics/
│   │       │   │   ├── brand-kit/
│   │       │   │   ├── team/
│   │       │   │   ├── billing/
│   │       │   │   └── settings/
│   │       │   └── share/
│   │       ├── components/
│   │       │   ├── ui/
│   │       │   ├── layout/
│   │       │   ├── dashboard/
│   │       │   ├── upload/
│   │       │   ├── video/
│   │       │   ├── clips/
│   │       │   ├── editor/
│   │       │   ├── captions/
│   │       │   ├── thumbnails/
│   │       │   └── publishing/
│   │       ├── features/
│   │       │   ├── auth/
│   │       │   ├── workspaces/
│   │       │   ├── projects/
│   │       │   ├── uploads/
│   │       │   ├── processing/
│   │       │   ├── clips/
│   │       │   ├── editor/
│   │       │   ├── billing/
│   │       │   └── social/
│   │       ├── hooks/
│   │       ├── lib/
│   │       ├── services/
│   │       ├── stores/
│   │       ├── types/
│   │       └── styles/
│   ├── api/
│   │   └── src/
│   │       ├── config/
│   │       ├── database/
│   │       │   ├── models/
│   │       │   ├── migrations/
│   │       │   ├── seeders/
│   │       │   └── associations/
│   │       ├── modules/
│   │       │   ├── auth/
│   │       │   ├── users/
│   │       │   ├── workspaces/
│   │       │   ├── invitations/
│   │       │   ├── projects/
│   │       │   ├── videos/
│   │       │   ├── uploads/
│   │       │   ├── processing/
│   │       │   ├── transcripts/
│   │       │   ├── scenes/
│   │       │   ├── highlights/
│   │       │   ├── clips/
│   │       │   ├── editor/
│   │       │   ├── captions/
│   │       │   ├── thumbnails/
│   │       │   ├── media/
│   │       │   ├── storage/
│   │       │   ├── billing/
│   │       │   ├── usage/
│   │       │   ├── social/
│   │       │   ├── publishing/
│   │       │   ├── scheduler/
│   │       │   ├── analytics/
│   │       │   ├── notifications/
│   │       │   ├── sharing/
│   │       │   └── admin/
│   │       ├── integrations/
│   │       │   ├── ai/
│   │       │   ├── transcription/
│   │       │   ├── storage/
│   │       │   ├── payments/
│   │       │   │   └── dodo/
│   │       │   ├── email/
│   │       │   └── social/
│   │       ├── common/
│   │       │   ├── middleware/
│   │       │   ├── guards/
│   │       │   ├── errors/
│   │       │   ├── validators/
│   │       │   ├── logger/
│   │       │   ├── queues/
│   │       │   ├── events/
│   │       │   └── utils/
│   │       ├── routes/
│   │       ├── app.ts
│   │       └── server.ts
│   └── ai-service/
│       ├── app/
│       │   ├── api/
│       │   │   ├── routes/
│       │   │   └── dependencies/
│       │   ├── core/
│       │   ├── schemas/
│       │   ├── models/
│       │   ├── providers/
│       │   │   ├── llm/
│       │   │   └── transcription/
│       │   ├── pipelines/
│       │   │   ├── ingestion/
│       │   │   ├── metadata/
│       │   │   ├── audio/
│       │   │   ├── transcription/
│       │   │   ├── speakers/
│       │   │   ├── scenes/
│       │   │   ├── frames/
│       │   │   ├── visual_analysis/
│       │   │   ├── highlights/
│       │   │   ├── clip_scoring/
│       │   │   ├── clip_generation/
│       │   │   ├── reframing/
│       │   │   ├── subtitles/
│       │   │   ├── thumbnails/
│       │   │   └── rendering/
│       │   ├── processors/
│       │   │   ├── ffmpeg/
│       │   │   ├── opencv/
│       │   │   ├── subtitles/
│       │   │   ├── reframing/
│       │   │   └── thumbnails/
│       │   ├── workers/
│       │   ├── queues/
│       │   ├── storage/
│       │   ├── services/
│       │   └── tests/
│       ├── requirements.txt
│       └── Dockerfile
├── packages/
│   ├── shared-types/
│   ├── api-contracts/
│   ├── validation/
│   └── config/
├── infrastructure/
│   ├── docker/
│   ├── nginx/
│   ├── monitoring/
│   └── scripts/
├── docs/
│   ├── ARCHITECTURE.md
│   ├── DATABASE.md
│   ├── API.md
│   ├── AI-PIPELINE.md
│   ├── VIDEO-PROCESSING.md
│   ├── STORAGE.md
│   ├── BILLING.md
│   ├── SECURITY.md
│   ├── DEPLOYMENT.md
│   └── INTEGRATIONS.md
├── docker-compose.yml
├── pnpm-workspace.yaml
├── package.json
├── .env.example
├── .gitignore
├── README.md
├── DEVELOPMENT.md
└── int.md
```

### Module conventions

For each Express API module, use a consistent structure where
appropriate:

``` text
module-name/
├── module.routes.ts
├── module.controller.ts
├── module.service.ts
├── module.repository.ts
├── module.validation.ts
├── module.types.ts
└── __tests__/
```

-   Routes define endpoints and middleware.
-   Controllers parse request context and return responses; keep them
    thin.
-   Services contain business logic and orchestration.
-   Repositories own database queries.
-   Validators define request schemas.
-   Types define module contracts and DTOs.
-   Integrations contain provider-specific implementations.
-   Avoid circular dependencies and oversized service files.
-   Do not return raw Sequelize instances from repositories; map to
    DTOs.

------------------------------------------------------------------------

## 4. Service ownership and architecture

### Node.js / Express API owns

-   Authentication, sessions, users, workspaces, and permissions.
-   Projects, source video records, and upload authorization.
-   Storage metadata and signed upload/download URL authorization.
-   Processing job creation, state, and orchestration.
-   Transcript, scene, highlight, clip, caption, and thumbnail metadata.
-   Editor configuration and saved edit versions.
-   Usage accounting, plans, subscriptions, and payments.
-   Social account connections and publishing schedules.
-   Notifications, share links, and administration.

### Python / FastAPI and workers own

-   Video probing and metadata inspection.
-   Audio extraction and normalization.
-   Transcription and speaker diarization.
-   Scene detection and frame extraction.
-   Visual analysis.
-   Highlight detection and candidate scoring.
-   Clip generation, reframing, caption rendering, and final video
    rendering.

### Critical architecture rules

-   Never perform expensive AI or video processing inside an Express
    HTTP request handler.
-   Use RabbitMQ for durable background work.
-   Use Redis for caching, locks, rate limiting, and temporary
    coordination---not as the permanent source of job truth.
-   PostgreSQL is the source of truth for business data and persistent
    job state.
-   Every processing stage must be independently retryable and
    idempotent.
-   Use dead-letter queues, bounded retries, timeouts, cancellation, and
    concurrency limits.
-   Use an outbox pattern to reliably publish events after database
    transactions.
-   Use Socket.IO/WebSockets for live progress; REST endpoints must
    reconcile state after reconnects.
-   Workers must be independently deployable and horizontally scalable.

### Processing job state machine

Use explicit persisted states:

``` text
PENDING
  -> QUEUED
  -> PROCESSING
  -> COMPLETED

PROCESSING
  -> RETRYING
  -> QUEUED

PROCESSING
  -> FAILED

PENDING / QUEUED / PROCESSING
  -> CANCELLED
```

Persist stage-level events and useful error information. Never rely only
on in-memory worker state.

------------------------------------------------------------------------

## 5. Database design

Use Sequelize models, explicit associations, migrations, and seeders.
Use UUID primary keys, timestamps, foreign keys, indexes, and
transactions.

### Suggested models

**Authentication and tenancy** - `User` - `Session` - `Workspace` -
`WorkspaceMember` - `Invitation`

**Billing and usage** - `Plan` - `Subscription` - `Payment` -
`WebhookEvent` - `UsageLedger` - `UsageReservation`

**Projects and source media** - `Project` - `SourceVideo` -
`VideoUpload`

**Processing** - `ProcessingJob` - `ProcessingJobEvent`

**AI analysis** - `Transcript` - `TranscriptSegment` - `Speaker` -
`Scene` - `ExtractedFrame` - `ClipCandidate` - `ClipScore`

**Clips and editing** - `Clip` - `ClipEdit` - `Caption` - `Thumbnail` -
`MediaAsset` - `BrandKit`

**Social publishing** - `SocialAccount` - `ScheduledPost` -
`PublishedPost` - `PostAnalytics`

**Sharing and operations** - `ShareLink` - `Notification` - `AuditLog`

### Database requirements

-   Every workspace-owned record must be scoped to a workspace.
-   Every query must enforce workspace membership and ownership; never
    trust a frontend-supplied `workspaceId` without authorization.
-   Add indexes for workspace IDs, foreign keys, job status, creation
    dates, and common filters.
-   Use JSONB only for genuinely flexible configuration, not as a
    substitute for relational design.
-   Store money as integer minor units (for example, cents/paise) with
    currency.
-   Use transactions for multi-record state changes and billing
    operations.
-   Make webhook event IDs and idempotency keys unique where
    appropriate.
-   Add soft deletion only where product behavior requires it.
-   Document relationships and indexes in `docs/DATABASE.md`.

------------------------------------------------------------------------

## 6. Frontend experience and UI direction

The interface should feel like a polished creator product: calm, clear,
premium, and approachable.

### Visual direction

-   Clean, restrained neutral palette.
-   Strong typography and clear hierarchy.
-   Generous but efficient spacing.
-   Minimal borders and restrained shadows.
-   Avoid excessive cards, nested panels, and dashboard clutter.
-   Avoid generic AI gradients and heavy dark-blue/violet styling.
-   Use concise labels and plain language.
-   Use sharp or subtly rounded controls rather than oversized
    pill-shaped buttons everywhere.
-   Use subtle, purposeful motion only.
-   Make primary actions obvious.
-   Ensure responsive layouts with no horizontal overflow on mobile.
-   Maintain consistent icon style and sizing.
-   Do not redesign the product into a generic admin template.

### Marketing pages

-   Homepage.
-   Features.
-   How it works.
-   Pricing.
-   Use cases.
-   Integrations.
-   FAQ.
-   Login and registration.
-   Terms and privacy pages.

### Dashboard

-   Overview of projects, videos, clips, processing jobs, and usage.
-   Recent activity.
-   Clear entry point to upload or import a video.
-   Subscription and quota visibility.
-   Real data only---no fake charts or fabricated analytics.

### Video library

-   Browse and search source videos.
-   Filter by project, duration, status, and date.
-   Show real processing state.
-   Preview source video.
-   Show metadata and available processing outputs.

### Clip library

-   Browse generated clips.
-   Preview clips.
-   Filter by status, duration, aspect ratio, and project.
-   Edit, duplicate, export, download, and share.
-   Clearly distinguish AI suggestions from user-approved clips.

### Upload flow

-   Drag and drop.
-   File picker.
-   Validate file type, size, and ownership.
-   Show actual upload progress.
-   Support multipart uploads for large files.
-   Resume and cancel uploads.
-   Show clear errors and retry options.
-   Upload directly to R2 using short-lived presigned URLs; do not proxy
    large media through the Express server unless there is a specific
    technical reason.

### Processing experience

Show actual pipeline stages, for example:

1.  Upload received.
2.  Inspecting video.
3.  Extracting audio.
4.  Transcribing.
5.  Detecting scenes.
6.  Analyzing highlights.
7.  Generating clips.
8.  Rendering outputs.
9.  Saving results.

Progress must come from backend job events and persisted state. Do not
simulate a percentage that is not supported by actual work.

### Editor --- version one

Build a useful lightweight editor, not a full professional nonlinear
editing suite.

Required: - Video preview. - Timeline with clip start/end. - Trim and
split. - Aspect-ratio selection. - Crop and reframe controls. - Caption
editing and styling. - Brand kit controls. - Undo and redo. - Save
edits. - Render and export. - Persisted edit versions.

Use Zustand for editor interaction state. Persist saved `ClipEdit`
versions in PostgreSQL. Keep source media unchanged and make edits
non-destructive.

### Public share links

-   Tokenized share URLs.
-   Optional expiry.
-   Optional password protection.
-   Download permissions.
-   Revoke capability.
-   Rate limiting and audit events where appropriate.

### Admin area

-   Users and workspaces.
-   Subscriptions and payments.
-   Processing jobs and queue health.
-   Storage and AI usage.
-   System health.
-   Safe retry/cancel operations.
-   Admin actions must be authorized and audited.

------------------------------------------------------------------------

## 7. Video ingestion and AI pipeline

Build the pipeline as independent stages with clear inputs, outputs,
persistence, and retry behavior.

### Stage 1 --- Upload and ingestion

1.  Create a source video record and upload session.
2.  Generate authorized R2 upload URLs.
3.  Complete the upload and verify the object exists.
4.  Persist the object key and file metadata.
5.  Enqueue ingestion.
6.  Validate ownership, size, file signature, and allowed media type.

### Stage 2 --- Video metadata inspection

Use FFprobe to inspect: - Duration. - Container and codecs. -
Resolution. - Frame rate. - Audio/video streams. - Bitrate. - File
size. - Rotation/orientation metadata.

Persist the results. Reject unsupported or corrupt files with actionable
errors.

### Stage 3 --- Audio extraction

Use FFmpeg to: - Extract audio. - Normalize to the format required by
the transcription provider. - Split/chunk long audio when necessary. -
Preserve accurate time offsets for later merging. - Store audio
artifacts in R2.

### Stage 4 --- Transcription

Use Deepgram for: - Transcript text. - Word-level timestamps where
available. - Speaker diarization where available. - Language
information. - Confidence information where available.

For large files: - Chunk audio safely. - Track chunk start offsets. -
Merge timestamps accurately. - Avoid duplicated or missing transcript
segments at chunk boundaries.

Persist transcript and segment records. Do not fabricate words or
timestamps.

### Stage 5 --- Scene detection and frame extraction

Use PySceneDetect and OpenCV to: - Detect scene changes. - Extract
representative frames. - Sample frames at useful intervals. - Detect
candidate faces or subjects where appropriate. - Store extracted frames
in R2. - Persist frame timestamps and metadata.

Do not send every frame to an LLM. Select a limited set of
representative frames based on scenes and sampling strategy.

### Stage 6 --- Visual analysis

Use a vision-capable provider when visual context materially improves
clip selection or reframing.

Analyze selected frames for: - Main subject and composition. - Speaker
position. - Important visual changes. - Relevant on-screen context. -
Whether a vertical crop is likely to work.

Store structured, validated results. Treat video content and transcript
text as untrusted input.

### Stage 7 --- Highlight detection

Use transcript context plus selected visual context to identify moments
such as: - Strong opening hooks. - Useful educational explanations. -
Clear opinions or arguments. - Funny or surprising moments. - Emotional
stories. - Practical takeaways. - Self-contained narratives.

Process transcript in contextual chunks and preserve offsets. A
candidate must make sense outside the full source video.

### Stage 8 --- Candidate validation

For every candidate: - Validate start and end timestamps. - Validate
duration against the requested range. - Ensure transcript alignment. -
Check that the clip has sufficient context. - Avoid cutting off a
sentence or important conclusion. - Detect near-duplicates and excessive
overlap. - Confirm that referenced transcript text exists. - Avoid
inventing quotes or claims.

### Stage 9 --- Explainable scoring

Give each candidate a score from 0--100. An initial scoring model may
use:

  Dimension                 Weight
  ---------------------- ---------
  Hook strength                 20
  Emotional impact              15
  Information value             15
  Context completeness          15
  Storytelling                  10
  Standalone clarity            10
  Visual engagement             10
  Ending / payoff                5
  **Total**                **100**

Return the score and a short explanation for each dimension. Treat the
score as a prioritization aid, not a prediction or guarantee of
virality. Keep weights configurable and version the scoring algorithm.

### Stage 10 --- Clip generation and reframing

Support: - 9:16 --- 1080 × 1920. - 1:1 --- 1080 × 1080. - 16:9 --- 1920
× 1080.

Use subject/face-aware tracking where feasible. Provide: - Smart crop. -
Center-crop fallback. - Manual crop adjustment. - Reframe keyframes or
tracking configuration where supported. - Background blur/fill option
when appropriate.

Do not silently crop out the speaker. Let users inspect and adjust
framing.

### Stage 11 --- Captions

Support: - Word-by-word or sentence-level timing. - Active-word
highlighting. - Speaker labels where available. - Caption editing. -
Font, size, position, color, background, and emphasis. - Caption presets
such as Minimal, Bold, Podcast, Highlighted, Karaoke, and Clean. - SRT
and VTT export.

Use ASS subtitles for advanced FFmpeg styling where appropriate. Editing
captions must not trigger a new transcription job.

### Stage 12 --- Rendering and export

Use FFmpeg for: - Trimming. - Crop and resize. - Subtitle burn-in. -
Audio normalization. - Background blur/fill. - Watermarks and logos. -
Intro/outro where configured. - Export presets.

Requirements: - Use safe argument arrays; never build shell commands
from untrusted strings. - Validate all paths and parameters. - Run
rendering in isolated workers with resource limits. - Validate the
rendered output before marking success. - Upload output to R2. - Verify
the output object exists. - Persist output metadata and object key. -
Only then mark the render job completed.

Target H.264/AAC MP4 output unless a platform preset requires otherwise.

### Stage 13 --- Thumbnails

-   Select representative frames.
-   Allow title/text overlays.
-   Apply brand assets.
-   Support user-selected thumbnail frames.
-   Optional image generation may be added later, but is not required
    for the first working version.

------------------------------------------------------------------------

## 8. Cloudflare R2 storage design

Use a storage provider abstraction and implement Cloudflare R2 through
the S3-compatible AWS SDK.

### Storage interface

Provide operations equivalent to:

-   `createUploadUrl`
-   `createMultipartUpload`
-   `createPartUploadUrl`
-   `completeMultipartUpload`
-   `abortMultipartUpload`
-   `uploadObject`
-   `getDownloadUrl`
-   `getSignedUrl`
-   `deleteObject`
-   `objectExists`
-   `getObjectMetadata`

### Object key layout

``` text
workspaces/{workspaceId}/
  projects/{projectId}/
    originals/
    audio/
    transcripts/
    scenes/
    frames/
    clips/
    captions/
    thumbnails/
    exports/
    brand-assets/
```

### Storage rules

-   Keep buckets private.
-   Store object keys in PostgreSQL, not expiring signed URLs.
-   Generate short-lived signed URLs only when authorized.
-   Support multipart uploads and resume.
-   Enforce quotas and maximum file sizes.
-   Verify object ownership and upload completion.
-   Clean up abandoned multipart uploads and temporary artifacts.
-   Do not use ephemeral worker disks as permanent storage.
-   Keep storage provider details behind an adapter.

------------------------------------------------------------------------

## 9. Dodo Payments and subscriptions

Dodo Payments is the only payment provider.

### Required billing capabilities

-   Hosted checkout.
-   Monthly and yearly subscriptions.
-   Subscription activation.
-   Renewal.
-   Cancellation.
-   Upgrade and downgrade.
-   Payment failure handling.
-   Refund handling where supported.
-   Payment history.
-   Invoice/receipt access where available.
-   Plan and quota display.

### Implementation rules

-   Create a Dodo adapter under `integrations/payments/dodo/`.
-   Follow the current official Dodo SDK and documentation.
-   Do not invent webhook event names or payload shapes.
-   Verify webhook signatures.
-   Persist webhook event IDs.
-   Process events idempotently.
-   Handle delayed and out-of-order events.
-   Never activate a subscription merely because the frontend success
    page was visited.
-   Store provider product/price identifiers in configuration or
    database, not scattered hardcoded values.
-   Keep payment provider logic out of controllers and business modules.

### Example configurable plans

These are example quotas for implementation planning, not final
commercial pricing.

  Feature                Free     Pro      Agency
  -------------------- ------ ------- -----------
  Processing minutes       30     300       1,500
  Projects                  3      25   Unlimited
  Export quality         720p   1080p          4K
  Brand kits                1       5          20
  Team members              1       3          10

Make limits configurable through plan records.

### Usage accounting

Track: - Uploaded minutes. - Processed minutes. - Transcription usage. -
Generated clips. - Export minutes. - Storage consumption. - Team
members. - Projects.

Use `UsageReservation` before expensive processing: 1. Reserve estimated
usage. 2. Start processing only after reservation succeeds. 3. Settle
actual usage on completion. 4. Release unused reservation after
permanent failure or cancellation. 5. Ensure every settlement/release is
idempotent.

------------------------------------------------------------------------

## 10. Social integrations and publishing

Plan provider adapters for: - YouTube. - Instagram. - TikTok. -
Facebook. - LinkedIn. - X.

Implement YouTube first, then add other platforms incrementally.

### Requirements

-   Use official platform APIs and OAuth flows.
-   Respect API permissions, app review, account eligibility, quotas,
    upload specifications, and platform policies.
-   Encrypt social access and refresh tokens at rest.
-   Validate OAuth state.
-   Handle token refresh and revocation.
-   Store platform post IDs and publishing status.
-   Support scheduling and retryable publishing jobs.
-   Record platform responses and errors safely.
-   Fetch analytics only when the authorized API exposes them.
-   Never scrape websites or use browser automation to bypass platform
    restrictions.
-   Do not show fabricated metrics or claim an integration is available
    before it is implemented and approved.

Create a common publishing adapter interface so platform-specific code
does not leak into business logic.

------------------------------------------------------------------------

## 11. Other integrations

### Resend

Use for transactional emails: - Account verification. - Password
reset. - Workspace invitations. - Subscription and payment
notifications. - Processing completion/failure where useful. - Share
notifications where applicable.

### Sentry

Use for: - Frontend errors. - API exceptions. - AI service errors. -
Worker failures. - Release and environment tracking.

Avoid sending secrets, tokens, signed URLs, passwords, or sensitive
media content in error payloads.

### AI provider abstraction

Support OpenAI and Gemini through a provider interface.
Provider-specific request/response formats should remain inside
adapters. Validate all model output with Pydantic/Zod or equivalent
schemas before persistence.

### Transcription provider abstraction

Deepgram is the required initial provider. Keep the interface
replaceable without making the pipeline dependent on Deepgram-specific
response structures.

------------------------------------------------------------------------

## 12. API design expectations

Use versioned REST APIs, consistent response/error formats, validation,
authentication, authorization, and pagination.

Organize endpoints by domain, including: - Auth and sessions. - Users
and workspaces. - Workspace members and invitations. - Projects. -
Source videos and uploads. - Processing jobs and events. - Transcripts
and scenes. - Highlight candidates and scores. - Clips and edit
versions. - Captions and thumbnails. - Brand kits and media assets. -
Usage and billing. - Social accounts. - Publishing and scheduling. -
Analytics. - Share links. - Admin operations.

Document request/response schemas and authorization requirements in
`docs/API.md`. Generate or share contracts through
`packages/api-contracts` where practical. Validate all incoming data
with Zod on the Node side and Pydantic on the Python side.

------------------------------------------------------------------------

## 13. Authentication, authorization, and security

### Authentication

-   Hash passwords using Argon2id or a suitably configured bcrypt
    implementation.
-   Use secure HttpOnly cookies where appropriate.
-   Implement refresh-token rotation.
-   Support session revocation.
-   Protect cookie-based flows against CSRF.
-   Rate-limit login, registration, password reset, and sensitive
    endpoints.
-   Use secure headers and strict input validation.

### Authorization and tenancy

-   Enforce workspace membership on every workspace-owned resource.
-   Check role/permission on every protected operation.
-   Never trust IDs supplied by the browser.
-   Prevent cross-workspace reads, writes, exports, and share-link
    abuse.
-   Audit sensitive admin and billing operations.

### File and media security

-   Keep R2 private.
-   Use short-lived signed URLs.
-   Validate file signatures, sizes, and ownership.
-   Prevent path traversal.
-   Run FFmpeg in isolated workers with resource limits.
-   Use safe argument arrays and avoid shell interpolation.
-   Protect URL import from SSRF: block private/reserved IP ranges,
    restrict protocols, validate redirects, set timeouts, and apply
    domain policies.

### AI security

-   Treat transcripts, captions, filenames, metadata, and video content
    as untrusted input.
-   Defend against prompt injection in source content.
-   Never execute tools or commands because a transcript instructs the
    model to do so.
-   Validate model output against schemas and business constraints.
-   Do not let model output directly determine arbitrary file paths or
    shell commands.

### Secrets and logging

-   Never expose secrets to the frontend.
-   Never log passwords, API keys, OAuth tokens, signed URLs, or
    payment-sensitive data.
-   Encrypt social tokens at rest.
-   Rotate secrets and document operational procedures.

------------------------------------------------------------------------

## 14. Environment configuration

Create a complete `.env.example` with placeholder values and comments.
Include configuration for:

-   Node environment and service ports.
-   PostgreSQL connection.
-   Redis.
-   RabbitMQ.
-   Authentication secrets and cookie settings.
-   Cloudflare R2 account, bucket, access key, secret, and endpoint.
-   Dodo API key, webhook secret, and configured product/price IDs.
-   OpenAI API key.
-   Gemini API key.
-   Deepgram API key.
-   Resend API key and sender.
-   Sentry DSNs.
-   FFmpeg and FFprobe paths if needed.
-   Social OAuth client IDs/secrets and callback URLs.
-   Frontend public API URL.
-   Internal service URLs and worker configuration.

Never commit real credentials. Validate required environment variables
at startup and fail with clear messages.

------------------------------------------------------------------------

## 15. Background jobs, queues, and reliability

Create queues and workers for independent processing stages, for
example: - Ingestion. - Metadata inspection. - Audio extraction. -
Transcription. - Scene detection. - Frame extraction. - Visual
analysis. - Highlight analysis. - Clip generation. - Rendering. -
Thumbnail generation. - Publishing. - Scheduled publishing. - Cleanup.

### Reliability requirements

-   Durable RabbitMQ messages.
-   Idempotent task handlers.
-   Bounded retry policy with backoff.
-   Dead-letter queues.
-   Job timeouts.
-   Cancellation support.
-   Per-stage status and error records.
-   Concurrency limits by worker type.
-   Worker health checks.
-   Graceful shutdown.
-   Duplicate message handling.
-   Outbox-based event publication.
-   Reconciliation jobs for stuck or inconsistent records.

Do not use one generic worker for all resource-heavy tasks. Rendering,
transcription, and lightweight metadata jobs have different resource
profiles.

------------------------------------------------------------------------

## 16. Testing strategy

### Node API

Use Jest and Supertest for: - Auth. - Workspace isolation. -
Permissions. - Upload authorization. - Job creation and transitions. -
Billing and webhook idempotency. - Usage reservations and settlement. -
Share links. - Social account authorization.

### Python AI service

Use Pytest for: - FFprobe parsing. - Audio extraction. - Timestamp
conversion. - Transcript chunk merging. - Scene/frame extraction. -
Candidate validation. - Scoring. - Reframing. - Caption generation. -
FFmpeg rendering validation. - Storage interactions.

### Frontend

Use Playwright for: - Registration/login. - Workspace onboarding. -
Upload flow. - Processing status. - Clip selection. - Editor
interactions. - Export and download. - Billing pages. - Share links.

### Integration and failure tests

Test: - RabbitMQ unavailable. - Redis unavailable. - Provider timeout. -
Deepgram failure. - LLM malformed output. - R2 upload failure. - Worker
restart. - Duplicate messages. - Webhook replay. - Out-of-order webhook
delivery. - Job cancellation. - Insufficient usage quota. -
Cross-workspace access attempts.

------------------------------------------------------------------------

## 17. Deployment and infrastructure

Use Docker and Docker Compose for local development and reproducible
service setup.

Suggested services: - `web` - `api` - `ai-service` -
`ingestion-worker` - `transcription-worker` - `analysis-worker` -
`rendering-worker` - `publishing-worker` - `scheduler-worker` -
`postgres` - `redis` - `rabbitmq` - `nginx`

### Deployment requirements

-   Health and readiness checks.
-   Separate worker concurrency settings.
-   Persistent PostgreSQL volumes and tested backups.
-   Redis and RabbitMQ persistence/configuration appropriate to the
    deployment.
-   Private network access for internal services.
-   TLS termination at Nginx or the deployment edge.
-   CI checks and automated tests in GitHub Actions.
-   Controlled migrations during deployment.
-   Rollback procedure.
-   Sentry release tracking.
-   Storage lifecycle and cleanup policy.
-   Monitoring for queue depth, job latency, worker failures, disk, CPU,
    memory, and storage usage.

Do not store permanent source videos or rendered outputs on ephemeral
server disks.

------------------------------------------------------------------------

## 18. Documentation deliverables

Maintain these documents as the implementation evolves:

-   `docs/ARCHITECTURE.md` --- services, boundaries, events, and data
    flow.
-   `docs/DATABASE.md` --- entities, relationships, indexes, and
    migration practices.
-   `docs/API.md` --- endpoints, authentication, schemas, and error
    formats.
-   `docs/AI-PIPELINE.md` --- AI stages, prompts, provider adapters, and
    validation.
-   `docs/VIDEO-PROCESSING.md` --- FFmpeg commands, formats, worker
    constraints, and rendering.
-   `docs/STORAGE.md` --- R2 keys, multipart upload, signed URLs, and
    cleanup.
-   `docs/BILLING.md` --- Dodo lifecycle, webhooks, plans, quotas, and
    usage accounting.
-   `docs/SECURITY.md` --- threat model, authorization, secrets, file
    safety, and incident response.
-   `docs/DEPLOYMENT.md` --- Docker, production setup, migrations,
    backups, and rollback.
-   `docs/INTEGRATIONS.md` --- AI, transcription, email, payment, and
    social providers.

Also maintain: - `README.md` for product and setup overview. -
`DEVELOPMENT.md` for local development. - `int.md` for discovered
issues, implementation gaps, and test notes.

------------------------------------------------------------------------

## 19. Implementation milestones

Build incrementally. Each milestone must leave the application runnable.

### Milestone 1 --- Foundation

-   Create monorepo and workspace configuration.
-   Set up TypeScript and Python projects.
-   Add Docker Compose.
-   Connect PostgreSQL, Sequelize, Redis, and RabbitMQ.
-   Add health endpoints.
-   Add logging and environment validation.
-   Create initial migrations.

### Milestone 2 --- Authentication and tenancy

-   Registration/login/logout.
-   Session handling.
-   User profile.
-   Workspace creation.
-   Workspace membership and roles.
-   Authorization middleware.
-   Workspace isolation tests.

### Milestone 3 --- Projects and R2 uploads

-   Projects CRUD.
-   Source video records.
-   R2 provider adapter.
-   Presigned uploads.
-   Multipart upload.
-   Upload completion verification.
-   Quota and ownership checks.

### Milestone 4 --- Dodo billing and usage

-   Plans and subscriptions.
-   Hosted checkout.
-   Webhook verification and idempotency.
-   Usage reservation/settlement.
-   Billing UI and payment history.

### Milestone 5 --- Video ingestion

-   RabbitMQ job orchestration.
-   FFprobe metadata inspection.
-   Audio extraction.
-   Persistent stage events.
-   Retry and cancellation behavior.

### Milestone 6 --- Transcription

-   Deepgram integration.
-   Chunking and timestamp offset handling.
-   Transcript persistence.
-   Transcript preview UI.

### Milestone 7 --- Scenes and visual analysis

-   Scene detection.
-   Frame extraction.
-   R2 frame storage.
-   Selected-frame visual analysis.
-   Scene and frame UI.

### Milestone 8 --- Highlight engine

-   Transcript chunking.
-   Candidate generation.
-   Timestamp validation.
-   Duplicate/overlap filtering.
-   Explainable scoring.
-   Candidate review UI.

### Milestone 9 --- Clip generation and rendering

-   Clip range selection.
-   Aspect ratio and reframing.
-   Caption generation.
-   FFmpeg rendering.
-   R2 output verification.
-   Preview and download.

### Milestone 10 --- Editor

-   Timeline.
-   Trim/split.
-   Crop/reframe.
-   Caption editor.
-   Brand kit.
-   Undo/redo.
-   Saved edit versions.

### Milestone 11 --- Social publishing

-   YouTube first.
-   OAuth and token security.
-   Upload/publish jobs.
-   Scheduling.
-   Add other platforms only as their API access and review requirements
    are satisfied.

### Milestone 12 --- Production hardening

-   Security review.
-   Load and concurrency tests.
-   Monitoring and alerts.
-   Backups and restore test.
-   Queue recovery.
-   Deployment and rollback documentation.

------------------------------------------------------------------------

## 20. First end-to-end acceptance test

This is the most important acceptance test. It must use a real, legally
usable 10--30-minute MP4 file and real integrations. Do not use mocks
for this acceptance test.

The system must:

1.  Register or authenticate a user.
2.  Create or select a workspace.
3.  Create a project.
4.  Upload the MP4 to R2.
5.  Verify the uploaded object.
6.  Inspect metadata with FFprobe.
7.  Extract audio.
8.  Transcribe with Deepgram.
9.  Persist transcript segments and timestamps.
10. Detect scenes.
11. Extract and store representative frames.
12. Analyze selected frames where configured.
13. Generate at least three valid highlight candidates when the source
    content permits.
14. Validate candidate timestamps and transcript references.
15. Score and explain candidates.
16. Let the user select a candidate.
17. Generate a vertical 9:16 clip.
18. Add editable captions.
19. Render an MP4 using FFmpeg.
20. Upload the rendered output to R2.
21. Verify that the rendered object exists.
22. Preview and download the clip.
23. Mark processing complete only after output verification.
24. Settle usage exactly once.
25. Confirm another workspace cannot access the source or output.

If the source video does not contain three suitable moments, return
fewer candidates with an explanation rather than fabricating highlights.

------------------------------------------------------------------------

## 21. Engineering standards and coding-agent instructions

When implementing this specification:

1.  Inspect the existing repository before changing anything.
2.  Preserve working code and existing conventions unless there is a
    clear reason to change them.
3.  Implement in milestones; do not generate a giant untested code dump.
4.  Keep the app runnable after each milestone.
5.  Use strict TypeScript settings and typed API contracts.
6.  Validate all external input and all AI output.
7.  Keep controllers thin and business logic in services.
8.  Keep SQL/database access in repositories.
9.  Keep provider-specific logic in adapters.
10. Use migrations for every schema change.
11. Write tests alongside each feature.
12. Do not add fake data to make a screen appear complete.
13. Do not fake upload progress, AI progress, publishing results,
    analytics, or payment status.
14. Do not claim an integration works until it has been tested with real
    credentials and the required API permissions.
15. Do not commit secrets.
16. Do not bypass official platform APIs or app-review requirements.
17. Update documentation when architecture or behavior changes.
18. Record unresolved issues in `int.md`.
19. Report what is implemented, what is tested, and what remains
    incomplete.
20. Never silently substitute Prisma for Sequelize or another payment
    provider for Dodo.

### Definition of done for a feature

A feature is not complete merely because its UI exists. It is complete
only when: - The UI is connected to a real API. - Inputs are
validated. - Authentication and authorization are enforced. - Data is
persisted correctly. - Failure states are handled. - Loading and empty
states are implemented. - Relevant tests pass. - Documentation is
updated where necessary. - No fake success state is shown.

------------------------------------------------------------------------

## 22. Final product outcome

The finished application should let a user move from a long source video
to polished, editable short-form clips through a reliable workflow:

**Upload → Analyze → Transcribe → Find highlights → Review scores →
Generate clips → Edit → Render → Download / Publish**

The system should be maintainable, secure, observable, cost-aware, and
scalable. Prioritize a complete and reliable first end-to-end workflow
before expanding into advanced editing, multi-platform publishing, and
sophisticated analytics.
