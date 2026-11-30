# int.md – implementation notes, gaps and test status

Last updated: 2026-11-30 (Phase 2 – auth and workspaces)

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

## Not built yet

- **Invitations**, password reset, email verification, profile/password change, workspace deletion, ownership
  transfer. Invitations, reset and verification need Resend (not integrated). Until invitations exist, extra members
  can only be added directly in the database (the tests do this).
- Audit log for sensitive actions (`AuditLog` model not created).
- Session management UI (list/revoke devices); the API revokes sessions but exposes no list endpoint.
- Plans, quotas and limits on workspaces per user.
- Dodo billing, ingestion pipeline, transcription, highlights, editor, publishing (phases 4+).
- **Enqueueing ingestion after upload**: the upload completes and is verified, but no `ingestion` outbox event is written yet
  because there is no consumer until phase 5 (writing it now would just grow an unread queue). Add it in `UploadsService.complete`.
- **Real Cloudflare R2**: never exercised. Everything was run against a local S3-compatible container (RustFS). Follow
  "Going live with R2" in `docs/STORAGE.md` and record the result here.
- Storage quotas per workspace (needs plans, phase 4); orphan reconciliation between bucket and database; video metadata
  (duration, codecs: phase 5), thumbnails, and URL import (SSRF-guarded) from the spec.
- Socket.IO realtime: Nginx route reserved, no server code.
- Sentry: backend init + scrubbing implemented but **untested with a real DSN**; web has no Sentry yet.
- `packages/api-contracts`, `packages/validation`, and the remaining `docs/*.md` from the spec layout.
- Queue consumers/workers: only publishing + topology exist.
- Playwright and failure-injection tests (RabbitMQ/Redis down, etc.).

## Known limitations / decisions to revisit

- **Auth cost per request:** every authenticated request does one indexed query (session live and user active)
  in addition to verifying the JWT. That is what makes revocation immediate; cache it in Redis if it ever shows up in profiles.
- **Account enumeration:** `register` returns 409 for an existing email (standard UX trade-off). Login and refresh do not leak.
- **Dev cookies across ports:** web (:3000) and API (:4000) are same-site on localhost so cookies work, and the web app reads
  `clipo_csrf` from `document.cookie`. In production they share an origin behind Nginx.
- **Rate limiting** is Redis-backed and fails open if Redis is down. Credential endpoints: 10/min/IP, which also counts
  successful requests (tight for shared NATs/offices; revisit per-account limits).
- **Browser tests of uploads depend on bucket CORS** (`pnpm storage:setup`). A missing CORS rule shows up as a generic network error in the tray.
- **Docker:** the web and ai-service images and the full Nginx stack were not built or run locally (CI builds the images).
- **Windows:** `next build` standalone output is opt-in (`NEXT_OUTPUT=standalone`, set in the web Dockerfile) because
  tracing creates symlinks that Windows blocks without Developer Mode. Local Postgres uses port 5436 because 5432 is reserved here.
- **Versions:** TypeScript pinned to 5.9 (7.x breaks ts-jest/typescript-eslint); jose pinned to 5 (CommonJS). Zod 4,
  Express 5, Sentry SDK 11 and ESLint 10 are what `pnpm add` resolved.
- The outbox relay runs inside the API process (`OUTBOX_PUBLISHER_ENABLED`); move it to the scheduler worker before scaling out.
