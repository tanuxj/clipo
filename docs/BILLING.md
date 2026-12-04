# Billing

Dodo Payments is the only payment provider. There is **no free plan**: Basic, Pro and Agency are all paid, and a
workspace with no active subscription cannot create projects or upload (it can still read, play, download and delete
what it already has).

## Plans

Plans and limits are rows in `plans` / `plan_prices`, not code. **The numbers shipped are placeholders** (the spec's
example quotas; Basic reuses its lowest tier, and storage is an addition). Change them with SQL or a migration.

| | Basic | Pro | Agency |
| --- | --- | --- | --- |
| Processing minutes / month | 30 | 300 | 1,500 |
| Projects | 3 | 25 | unlimited |
| Export quality | 720p | 1080p | 4K |
| Brand kits | 1 | 5 | 20 |
| Team members | 1 | 3 | 10 |
| Storage | 25 GB | 100 GB | 500 GB |
| Monthly / yearly (placeholder, USD) | 19 / 190 | 49 / 490 | 149 / 1,490 |

Enforced today: active subscription, project count, storage, and processing minutes (reserved after probing, settled after audio extraction). Not yet enforceable because the features do not exist: export quality, brand kits, team members.

## Setting up Dodo

1. Create a **subscription** product for each plan and interval (6 products). Price and interval must match the table above
   (or update the table: Clipo shows its own price, so a mismatch is wrong for customers).
2. Put the product ids in `.env` (`DODO_PRODUCT_BASIC_MONTHLY`, ... `DODO_PRODUCT_AGENCY_YEARLY`), plus `DODO_API_KEY`,
   `DODO_WEBHOOK_SECRET`, `DODO_ENVIRONMENT` (`test_mode` first).
3. In Dodo, add a webhook endpoint `https://<api>/api/v1/webhooks/dodo` subscribed to `subscription.*`, `payment.*`, `refund.*`.
4. Start the API: it copies the product ids into `plan_prices` at boot (`pnpm billing:check` does it on demand).
5. Run **`pnpm billing:check`** (add `--checkout` for a real hosted checkout URL). It confirms the key works, every product exists,
   is recurring, and matches Clipo's price, currency and interval.
6. Complete a test purchase in Dodo test mode and confirm the workspace turns Active (see "Unverified assumptions").

Without credentials the app still runs: billing endpoints answer `503 BILLING_NOT_CONFIGURED`, nobody can subscribe, and
paid features stay locked.

## How a subscription becomes active

```
Browser            API                          Dodo
  | POST /billing/checkout                        |
  |--------------->| createCheckout(product, email, metadata{workspace_id,...})
  |                |--------------------------->  |
  |<--- checkoutUrl|                              |
  |---------------------- pay on Dodo's hosted page ->
  |<-- redirect to /billing?checkout=return       |   (page says "waiting for confirmation")
  |                |<-- signed webhook: subscription.active / payment.succeeded
  |                | verify signature -> store delivery -> upsert subscription
  |  (page polls)  |
  |<-- entitled: true
```

**Only a verified webhook activates a plan.** The return page changes nothing; it polls the API, which reads the subscription
row that webhooks maintain. "Refresh status" reads the subscription straight from Dodo's API (server to server) for a
delayed webhook.

### Webhook handling (`POST /api/v1/webhooks/dodo`)

- Raw body, Standard Webhooks signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`) verified with the Dodo SDK.
  Bad signature, tampered body, missing headers or a timestamp older than the library tolerance: `400`, nothing stored.
- Every verified delivery is stored once by `webhook-id` (`webhook_events`). A redelivery of a processed event returns `200 duplicate`.
- Subscription and payment rows carry the provider event time; an event **older than what is stored is ignored** (out-of-order delivery).
- Transient problems return `500` so Dodo retries, e.g. a payment that arrives before its subscription is known.
- Problems retrying cannot fix are stored as `FAILED` with a reason and answered `200` (needs a human): unknown product,
  no linkable workspace, a second live subscription for one workspace, a partial refund with no amount.
- Handled events: `subscription.{active, renewed, plan_changed, updated, on_hold, past_due, paused, cancelled, expired, failed, unpaused}`,
  `payment.{succeeded, failed, processing, cancelled}`, `refund.{succeeded, failed}`. Everything else is recorded and ignored.
- The plan comes from the **product id** in the event, never from metadata. The billing address is dropped before storage.
- A database constraint allows only one live (`ACTIVE`, `PAST_DUE`, `ON_HOLD`, `PAUSED`) subscription per workspace.

### Entitlement

`ACTIVE` and `PAST_DUE` (Dodo's grace state) grant access. `ON_HOLD`, `PAUSED`, `CANCELLED`, `EXPIRED`, `FAILED` and "no subscription" do not.
An `ACTIVE` subscription whose paid period ended more than 3 days ago with no renewal event stops granting access (covers a webhook
outage without locking out payers immediately). A scheduled cancellation keeps access until the period ends.

### Changing plan, cancelling

- **Change plan**: asks Dodo (`changePlan`, prorated immediately). The local plan changes only when Dodo's `subscription.plan_changed` arrives.
  Moving to a smaller plan is refused (`409 PLAN_LIMIT_EXCEEDED`) while projects, storage or members exceed the target's limits.
- **Cancel**: sets `cancel_at_next_billing_date` (end of period, never immediate). The provider's response is stored right away; **Keep my plan** undoes it.
- **Portal**: Dodo's customer portal for payment methods.
- Everything that spends money or shows payment history requires ADMIN or above; everyone in the workspace sees plan and usage.

## Usage accounting

`UsageService` implements reserve, settle, release (spec section 9) over `usage_reservations` and an append-only `usage_ledger`:

1. `reserve` before expensive work; refused with `402 QUOTA_EXCEEDED` (with limit, used, reserved, requested) if it would not fit.
2. `settle` with the real amount on completion; the unused part of the hold is returned automatically.
3. `release` on permanent failure or cancellation.

Quantities are integers (seconds). Every step is idempotent: the same `idempotencyKey` returns the same reservation, settling twice
writes one ledger row, releasing twice is a no-op. Operations for one workspace are serialised with a Postgres advisory lock, so
concurrent jobs cannot all fit under the same remaining quota (tested with 6 simultaneous reservations: exactly 3 succeed). Usage is counted
per billing period (the subscription's `current_period_start`), so a renewal starts at zero. Ingestion is the first caller: it reserves the video's duration once the probe succeeds (key `ingest:{videoId}:{run}`), settles it when the LAST configured stage finishes (audio, transcription, scenes, visual analysis or highlights, whichever is last; each settles only after its own completeness check), re-reserves it when a failed expensive stage is resumed, and releases it on failure, cancel or delete.

## Audit

Checkout creation, plan-change requests, cancellations, resumes and portal opens are written to `audit_logs` with the actor.

## Unverified assumptions (need a real Dodo test-mode run)

- Nothing here has been run against Dodo's servers (no credentials were available). Request shapes and event names come from the
  official SDK types; webhook signatures are verified for real in tests with the same algorithm.
- Dodo documents `metadata` on subscriptions but does not state that checkout-session `metadata` is copied onto the subscription.
  Clipo uses it to link a subscription to a workspace and **falls back to a single matching open checkout (same email and product)**;
  if neither works the event is stored `FAILED` for review. Confirm which path a real purchase takes.
- The exact timing and ordering of `subscription.*` versus `payment.*` events, and whether `subscription.updated` fires when
  `cancel_at_next_billing_date` changes. (Cancel/resume do not depend on it: the API response is applied directly.)
- Prices shown are Clipo's own; `pnpm billing:check` flags drift from the Dodo products.

## Local development without Dodo

`PAYMENTS_MODE=fake` replaces Dodo's HTTP API with an in-memory stand-in (checkout returns a URL back to the app, cancel/portal/invoice
work on subscriptions it has been told about by webhook). Webhook verification stays real, so you activate plans by sending signed events
(see `test/billing-fixtures.ts`). The API refuses to start with `fake` in production.
