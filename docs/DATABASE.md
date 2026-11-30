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

## Rules for new tables

- Workspace-owned data carries `workspace_id` (indexed) and is only ever queried through a repository that
  enforces membership.
- Money is stored as integer minor units plus currency.
- Index foreign keys, status columns and common filters. Use JSONB only for genuinely flexible config.
