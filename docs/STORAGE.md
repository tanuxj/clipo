# Storage

Object storage is accessed through the `StorageProvider` interface
(`apps/api/src/integrations/storage/storage.types.ts`). Cloudflare R2 is the production target; it is implemented
over the S3 API with the AWS SDK (`S3StorageProvider`). Nothing outside `integrations/storage` knows about R2 or S3.

## Environments

| Environment | Store | Notes |
| --- | --- | --- |
| Production | Cloudflare R2 | `R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com`, `R2_REGION=auto`, `R2_FORCE_PATH_STYLE=false` |
| Local dev, tests, CI | RustFS container (`docker compose up -d s3`) | `R2_ENDPOINT=http://localhost:9000`, `R2_REGION=us-east-1`, `R2_FORCE_PATH_STYLE=true` |

MinIO was used first but its project stopped publishing container images, so the local store is RustFS.
**The code has been exercised against RustFS, not against R2 itself.** The S3 calls used (presigned PUT/GET, multipart
create/list/complete/abort, HEAD, ranged GET, bulk delete, list, CORS, lifecycle) are all supported by R2, but verify
against a real R2 bucket before relying on it (see "Going live with R2").

## Key layout

```
workspaces/{workspaceId}/projects/{projectId}/originals/{videoId}.{ext}
```

Keys are built only from server-generated UUIDs and a whitelisted extension (`storage.keys.ts` rejects anything else).
The user's file name is stored in PostgreSQL for display and never becomes part of a key, so there is nothing to
traverse, collide on or inject. Folders for later stages (`audio/`, `transcripts/`, `frames/`, `clips/`, `exports/`, ...)
follow the same prefix.

## Rules

- Buckets are **private**. Browsers only ever hold short-lived presigned URLs (default 15 min, max 1 h).
- PostgreSQL stores object keys, never URLs.
- Uploads go **directly from the browser to the bucket**. The API only signs URLs and verifies the result.
- A video is `UPLOADED` only after the provider confirms the object exists with the declared size and a file signature
  matching its format (MP4/MOV/M4V `ftyp`, MKV/WebM EBML). Otherwise the object is deleted and the video is `FAILED`.
- Deleting a video or project removes the stored objects **before** the database rows, so an outage fails the request
  instead of orphaning files.

## Upload flow

```
POST /uploads                  -> server validates, picks SINGLE or MULTIPART, returns the plan
POST /uploads/:id/urls         -> presigned PUT URL (single) or per-part URLs (multipart)
PUT  <presigned url> ...       -> browser -> bucket, bytes counted by XHR progress events
GET  /uploads/:id              -> lists parts already stored (resume)
POST /uploads/:id/complete     -> server lists parts, assembles, verifies size + signature
POST /uploads/:id/abort        -> frees the multipart upload
```

- Files above `UPLOAD_MULTIPART_THRESHOLD_BYTES` (default 100 MiB) use multipart with `UPLOAD_PART_SIZE_BYTES` parts
  (default 16 MiB; grown automatically so a file never exceeds 9,500 parts).
- The server assembles from `ListParts`, not from client-supplied ETags, so the browser needs no `ETag` exposure and
  can't submit tampered part lists. Part sizes are checked against the plan before assembly.
- `complete` uses an atomic `INITIATED -> FINALIZING` claim, so concurrent calls can't both finalize. Any failure
  releases the claim; a crash mid-way is repaired by the cleanup job. Calling `complete` on a finished upload returns the same video.
- Resume: the browser keeps no state across reloads. It asks the server which parts exist (`GET /uploads/:id`) and the
  user re-selects the same file (name and size must match) so only missing parts are sent.

## Cleanup

| Mechanism | What it does |
| --- | --- |
| `UploadCleanupService` (every 10 min in the API process, `UPLOAD_CLEANUP_ENABLED`) | Cancels uploads past `UPLOAD_SESSION_TTL_HOURS` (default 24 h) and aborts their multipart upload; returns uploads stuck in `FINALIZING` for 15 min to `INITIATED`. Safe to run from several processes. |
| Bucket lifecycle rule | Abort incomplete multipart uploads after 1 day (set by `pnpm storage:setup`); reclaims parts if an abort call ever failed. |

## Setup

```bash
pnpm infra:up          # includes the s3 container
pnpm storage:setup     # creates the bucket if missing, applies CORS + lifecycle rule
```

CORS allows `GET`, `HEAD`, `PUT` from `CORS_ORIGINS` only. Re-run it when the web origin changes.

## Going live with R2

1. Create a **private** bucket and an API token limited to *Object Read & Write* on that bucket.
2. Set `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_REGION=auto`, `R2_FORCE_PATH_STYLE=false`.
3. Run `pnpm storage:setup` (or add the CORS and lifecycle rules in the dashboard).
4. Smoke test: upload one file under the multipart threshold and one above it, preview and download both.
5. Record the result in `int.md`.

## Known gaps

- No per-workspace storage quota yet (arrives with plans in the billing phase). Current limits: file size and concurrent uploads.
- A project delete racing with an in-flight upload can leave one orphaned object; there is no periodic reconciliation of bucket vs database yet.
- The bucket is not versioned and has no lifecycle for deleted-project data beyond immediate deletion.
