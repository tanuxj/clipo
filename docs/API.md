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

Not built yet: invitations, password reset, email verification, profile edits, workspace deletion, ownership transfer.
