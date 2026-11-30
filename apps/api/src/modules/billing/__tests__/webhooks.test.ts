import { QueryTypes } from 'sequelize';
import { getSequelize } from '../../../database/sequelize';
import {
  buildTestApp,
  closeDb,
  configureTestProducts,
  createProject,
  TEST_PRODUCTS,
  TestClient,
  wsPath,
} from '../../../../test/helpers';
import {
  deliver,
  newPaymentId,
  newSubscriptionId,
  paymentEvent,
  refundEvent,
  subscriptionEvent,
} from '../../../../test/billing-fixtures';

const app = buildTestApp();
const sql = <T extends object = Record<string, unknown>>(query: string, replacements: Record<string, unknown> = {}) =>
  getSequelize().query<T>(query, { replacements, type: QueryTypes.SELECT });

beforeAll(configureTestProducts);
afterAll(closeDb);

const PRO = TEST_PRODUCTS['pro:MONTH'];
const BASIC = TEST_PRODUCTS['basic:MONTH'];

async function newWorkspace() {
  const client = await TestClient.register(app);
  return { client, workspaceId: client.workspaceId, email: client.user.email };
}

const overview = async (c: TestClient) => (await c.get(wsPath(c, '/billing'))).body.data;
const eventRow = async (id: string) => (await sql<{ status: string; attempts: number; error: string | null }>(`SELECT status, attempts, error FROM webhook_events WHERE provider_event_id = :id`, { id }))[0];

describe('signature verification', () => {
  it('rejects unsigned, forged, tampered and replayed deliveries before storing anything', async () => {
    const { workspaceId } = await newWorkspace();
    const event = subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, workspaceId });
    const before = (await sql<{ n: number }>(`SELECT count(*)::int AS n FROM webhook_events`))[0]!.n;

    const unsigned = await deliver(app, event, { omitHeaders: true });
    const wrongSecret = await deliver(app, event, { secret: `whsec_${Buffer.from('some-other-secret-value-0123456789').toString('base64')}` });
    const tampered = await deliver(app, event, { tamper: true });
    const stale = await deliver(app, event, { signedAt: new Date(Date.now() - 20 * 60_000) }); // captured request replayed later

    for (const res of [unsigned, wrongSecret, tampered, stale]) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    }
    const after = (await sql<{ n: number }>(`SELECT count(*)::int AS n FROM webhook_events`))[0]!.n;
    expect(after).toBe(before);
  });

  it('accepts a correctly signed delivery', async () => {
    const { workspaceId } = await newWorkspace();
    const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, workspaceId }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: true, status: 'processed' });
  });
});

describe('activation', () => {
  it('activates the subscription ONLY via a verified webhook, and unlocks paid features', async () => {
    const { client, workspaceId } = await newWorkspace();
    expect((await overview(client)).entitled).toBe(false);
    expect((await client.post(wsPath(client, '/projects'), { name: 'Blocked' })).status).toBe(402);

    const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, workspaceId }));
    expect(res.status).toBe(200);

    const o = await overview(client);
    expect(o).toMatchObject({ entitled: true, plan: { code: 'pro' }, subscription: { status: 'ACTIVE', planCode: 'pro', interval: 'MONTH' } });
    expect((await client.post(wsPath(client, '/projects'), { name: 'Allowed now' })).status).toBe(201);
  });

  it('derives the plan from the product, never from anything else in the payload', async () => {
    const { client, workspaceId } = await newWorkspace();
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: BASIC, workspaceId, metadata: { workspace_id: workspaceId, plan_code: 'agency' } }));
    expect((await overview(client)).plan.code).toBe('basic');
  });

  it('flags an unknown product for review instead of guessing a plan', async () => {
    const { client, workspaceId } = await newWorkspace();
    const id = `msg_${newSubscriptionId()}`;
    const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: 'prod_does_not_exist', workspaceId }), { id });
    expect(res.status).toBe(200); // retrying cannot help, so the provider is told to stop
    expect(res.body.status).toBe('needs_review');
    expect(await eventRow(id)).toMatchObject({ status: 'FAILED' });
    expect((await eventRow(id))!.error).toMatch(/not configured for any plan/);
    expect((await overview(client)).entitled).toBe(false);
  });

  it('refuses to link a subscription to a workspace it cannot prove', async () => {
    const { client } = await newWorkspace();
    const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, metadata: {}, email: 'nobody@example.test' }));
    expect(res.body.status).toBe('needs_review');
    expect((await overview(client)).entitled).toBe(false);
  });

  it('ignores workspace metadata that points at a workspace that does not exist', async () => {
    const res = await deliver(app, subscriptionEvent('subscription.active', {
      subscriptionId: newSubscriptionId(), productId: PRO, metadata: { workspace_id: '00000000-0000-4000-8000-000000000000' }, email: 'ghost@example.test',
    }));
    expect(res.body.status).toBe('needs_review');
  });

  it('falls back to a single matching open checkout when metadata is missing', async () => {
    const { client, workspaceId, email } = await newWorkspace();
    await getSequelize().query(
      `INSERT INTO checkout_sessions (id, workspace_id, plan_price_id, provider_session_id, customer_email, created_at, updated_at)
       SELECT gen_random_uuid(), :workspaceId, pp.id, :sessionId, :email, now(), now() FROM plan_prices pp WHERE pp.provider_product_id = :product`,
      { replacements: { workspaceId, sessionId: `cks_${newSubscriptionId()}`, email, product: PRO } },
    );
    const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, metadata: {}, email }));
    expect(res.body.status).toBe('processed');
    expect((await overview(client)).entitled).toBe(true);
    // The checkout is closed once the subscription is active.
    const [row] = await sql<{ status: string }>(`SELECT status FROM checkout_sessions WHERE workspace_id = :workspaceId`, { workspaceId });
    expect(row!.status).toBe('COMPLETED');
  });

  it('does NOT guess when two workspaces share the email and product', async () => {
    const a = await newWorkspace();
    const b = await newWorkspace();
    const email = `shared-${Date.now()}@example.test`;
    for (const ws of [a, b]) {
      await getSequelize().query(
        `INSERT INTO checkout_sessions (id, workspace_id, plan_price_id, provider_session_id, customer_email, created_at, updated_at)
         SELECT gen_random_uuid(), :workspaceId, pp.id, :sessionId, :email, now(), now() FROM plan_prices pp WHERE pp.provider_product_id = :product`,
        { replacements: { workspaceId: ws.workspaceId, sessionId: `cks_${newSubscriptionId()}`, email, product: PRO } },
      );
    }
    const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, metadata: {}, email }));
    expect(res.body.status).toBe('needs_review');
    expect((await overview(a.client)).entitled).toBe(false);
    expect((await overview(b.client)).entitled).toBe(false);
  });

  it('refuses a second live subscription for the same workspace and leaves the first untouched', async () => {
    const { client, workspaceId } = await newWorkspace();
    const first = newSubscriptionId();
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: first, productId: PRO, workspaceId }));
    const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: BASIC, workspaceId }));
    expect(res.body.status).toBe('needs_review');
    const o = await overview(client);
    expect(o.plan.code).toBe('pro');
    const live = await sql(`SELECT 1 FROM subscriptions WHERE workspace_id = :workspaceId AND status = 'ACTIVE'`, { workspaceId });
    expect(live).toHaveLength(1);
  });

  it("a subscription event can never move a subscription to a different workspace", async () => {
    const a = await newWorkspace();
    const b = await newWorkspace();
    const sub = newSubscriptionId();
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: sub, productId: PRO, workspaceId: a.workspaceId }));
    // A later event for the same subscription claims workspace B in its metadata.
    await deliver(app, subscriptionEvent('subscription.renewed', { subscriptionId: sub, productId: PRO, workspaceId: b.workspaceId }, new Date(Date.now() + 1000)));
    expect((await overview(a.client)).subscription.status).toBe('ACTIVE');
    expect((await overview(b.client)).entitled).toBe(false);
  });
});

describe('idempotency and ordering', () => {
  it('acknowledges a redelivered webhook without applying it twice', async () => {
    const { workspaceId } = await newWorkspace();
    const id = `msg_${newSubscriptionId()}`;
    const event = subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, workspaceId });
    expect((await deliver(app, event, { id })).body.status).toBe('processed');
    const again = await deliver(app, event, { id });
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('duplicate');
    const rows = await sql(`SELECT 1 FROM webhook_events WHERE provider_event_id = :id`, { id });
    expect(rows).toHaveLength(1);
    expect((await eventRow(id))!.attempts).toBe(1); // processed once
  });

  it('ignores an event older than the stored state (out-of-order delivery)', async () => {
    const { client, workspaceId } = await newWorkspace();
    const sub = newSubscriptionId();
    const t0 = Date.now();
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: sub, productId: PRO, workspaceId }, new Date(t0)));
    // The newer event (payment failed -> on hold) is delivered first...
    await deliver(app, subscriptionEvent('subscription.on_hold', { subscriptionId: sub, productId: PRO, status: 'on_hold', workspaceId }, new Date(t0 + 60_000)));
    // ...then a delayed, older "renewed" arrives and must not resurrect the subscription.
    const id = `msg_${newSubscriptionId()}`;
    const late = await deliver(app, subscriptionEvent('subscription.renewed', { subscriptionId: sub, productId: PRO, status: 'active', workspaceId }, new Date(t0 + 30_000)), { id });
    expect(late.body.status).toBe('ignored');
    expect((await eventRow(id))!.status).toBe('IGNORED');
    expect((await overview(client)).subscription.status).toBe('ON_HOLD');
    expect((await overview(client)).entitled).toBe(false);
  });

  it('retries a payment that arrives before its subscription, then records it', async () => {
    const { client, workspaceId } = await newWorkspace();
    const sub = newSubscriptionId();
    const payId = newPaymentId();
    const msg = `msg_${newPaymentId()}`;
    const payment = paymentEvent('payment.succeeded', { paymentId: payId, subscriptionId: sub, amountMinor: 4900 });

    const early = await deliver(app, payment, { id: msg });
    expect(early.status).toBe(500); // transient: the provider should redeliver
    expect((await eventRow(msg))!.status).toBe('FAILED');

    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: sub, productId: PRO, workspaceId }));
    const retry = await deliver(app, payment, { id: msg });
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('processed');

    const list = (await client.get(wsPath(client, '/billing/payments'))).body.data;
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ status: 'SUCCEEDED', amountMinor: 4900, refundedMinor: 0, currency: 'USD', hasInvoice: true });
  });

  it('records a payment immediately when it carries the workspace in its metadata', async () => {
    const { client, workspaceId } = await newWorkspace();
    const res = await deliver(app, paymentEvent('payment.succeeded', { paymentId: newPaymentId(), amountMinor: 1900, workspaceId }));
    expect(res.status).toBe(200);
    expect((await client.get(wsPath(client, '/billing/payments'))).body.data.total).toBe(1);
  });

  it('keeps a failed payment visible but not invoiceable, and ignores a stale update to it', async () => {
    const { client, workspaceId } = await newWorkspace();
    const payId = newPaymentId();
    const t0 = Date.now();
    await deliver(app, paymentEvent('payment.failed', { paymentId: payId, workspaceId }, new Date(t0 + 5_000)));
    await deliver(app, paymentEvent('payment.processing', { paymentId: payId, workspaceId }, new Date(t0))); // older
    const [p] = (await client.get(wsPath(client, '/billing/payments'))).body.data.items;
    expect(p).toMatchObject({ status: 'FAILED', hasInvoice: false });
  });
});

describe('refunds', () => {
  it('adds up partial refunds, and counting the same refund twice changes nothing', async () => {
    const { client, workspaceId } = await newWorkspace();
    const payId = newPaymentId();
    await deliver(app, paymentEvent('payment.succeeded', { paymentId: payId, workspaceId, amountMinor: 2000 }));
    const payments = async () => (await client.get(wsPath(client, '/billing/payments'))).body.data.items[0];

    await deliver(app, refundEvent('refund.succeeded', { refundId: 'ref_a', paymentId: payId, amountMinor: 500 }));
    expect((await payments()).refundedMinor).toBe(500);

    // Same refund announced again under a different delivery id (e.g. provider re-sent it).
    await deliver(app, refundEvent('refund.succeeded', { refundId: 'ref_a', paymentId: payId, amountMinor: 500 }));
    expect((await payments()).refundedMinor).toBe(500);

    await deliver(app, refundEvent('refund.succeeded', { refundId: 'ref_b', paymentId: payId, amountMinor: 300 }));
    expect((await payments()).refundedMinor).toBe(800);
  });

  it('treats a full refund without an amount as the whole payment, and ignores failed refunds', async () => {
    const { client, workspaceId } = await newWorkspace();
    const payId = newPaymentId();
    await deliver(app, paymentEvent('payment.succeeded', { paymentId: payId, workspaceId, amountMinor: 1900 }));
    await deliver(app, refundEvent('refund.failed', { refundId: 'ref_x', paymentId: payId, amountMinor: 1900 }));
    expect((await client.get(wsPath(client, '/billing/payments'))).body.data.items[0].refundedMinor).toBe(0);
    await deliver(app, refundEvent('refund.succeeded', { refundId: 'ref_full', paymentId: payId, amountMinor: null, isPartial: false }));
    expect((await client.get(wsPath(client, '/billing/payments'))).body.data.items[0].refundedMinor).toBe(1900);
  });

  it('flags a partial refund with no amount rather than guessing', async () => {
    const { workspaceId } = await newWorkspace();
    const payId = newPaymentId();
    await deliver(app, paymentEvent('payment.succeeded', { paymentId: payId, workspaceId }));
    const res = await deliver(app, refundEvent('refund.succeeded', { refundId: 'ref_unknown', paymentId: payId, amountMinor: null, isPartial: true }));
    expect(res.body.status).toBe('needs_review');
  });
});

describe('subscription lifecycle', () => {
  it('moves between plans on plan_changed, and entitlement limits follow', async () => {
    const { client, workspaceId } = await newWorkspace();
    const sub = newSubscriptionId();
    const t0 = Date.now();
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: sub, productId: PRO, workspaceId }, new Date(t0)));
    expect((await overview(client)).usage.projects.limit).toBe(25);
    await deliver(app, subscriptionEvent('subscription.plan_changed', { subscriptionId: sub, productId: BASIC, workspaceId }, new Date(t0 + 1000)));
    const o = await overview(client);
    expect(o.plan.code).toBe('basic');
    expect(o.usage.projects.limit).toBe(3);
  });

  it('shows a scheduled cancellation while access continues until the period ends', async () => {
    const { client, workspaceId } = await newWorkspace();
    const sub = newSubscriptionId();
    const t0 = Date.now();
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: sub, productId: PRO, workspaceId }, new Date(t0)));
    await deliver(app, subscriptionEvent('subscription.updated', { subscriptionId: sub, productId: PRO, workspaceId, cancelAtPeriodEnd: true }, new Date(t0 + 1000)));
    const o = await overview(client);
    expect(o.subscription.cancelAtPeriodEnd).toBe(true);
    expect(o.entitled).toBe(true);
  });

  it.each([
    ['subscription.on_hold', 'on_hold', 'ON_HOLD'],
    ['subscription.cancelled', 'cancelled', 'CANCELLED'],
    ['subscription.expired', 'expired', 'EXPIRED'],
    ['subscription.failed', 'failed', 'FAILED'],
    ['subscription.paused', 'paused', 'PAUSED'],
  ] as const)('%s removes access to paid features but keeps existing data readable', async (type, providerStatus, ours) => {
    const { client, workspaceId } = await newWorkspace();
    const sub = newSubscriptionId();
    const t0 = Date.now();
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: sub, productId: PRO, workspaceId }, new Date(t0)));
    const project = await createProject(client, 'Kept');
    await deliver(app, subscriptionEvent(type, { subscriptionId: sub, productId: PRO, status: providerStatus, workspaceId }, new Date(t0 + 1000)));

    const o = await overview(client);
    expect(o).toMatchObject({ entitled: false, subscription: { status: ours } });
    expect((await client.post(wsPath(client, '/projects'), { name: 'Nope' })).status).toBe(402);
    // Locked out of new work, not out of their own library.
    expect((await client.get(wsPath(client, `/projects/${project.id}`))).status).toBe(200);
  });

  it('keeps access during the past_due grace state', async () => {
    const { client, workspaceId } = await newWorkspace();
    await deliver(app, subscriptionEvent('subscription.past_due', { subscriptionId: newSubscriptionId(), productId: PRO, status: 'past_due', workspaceId }));
    expect((await overview(client)).entitled).toBe(true);
  });

  it('stops entitlement when the paid period ended long ago and no renewal ever arrived', async () => {
    const { client, workspaceId } = await newWorkspace();
    const end = new Date(Date.now() - 10 * 86_400_000);
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, workspaceId, periodStart: new Date(end.getTime() - 30 * 86_400_000), periodEnd: end }));
    expect((await overview(client)).entitled).toBe(false);
  });

  it('records but does not act on event types billing does not use', async () => {
    const id = `msg_${newSubscriptionId()}`;
    const res = await deliver(app, { business_id: 'bus_test', type: 'dispute.opened', timestamp: new Date().toISOString(), data: {} }, { id });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ignored');
    expect((await eventRow(id))!.status).toBe('IGNORED');
  });

  it('does not store the customer billing address from webhook payloads', async () => {
    const { workspaceId } = await newWorkspace();
    const id = `msg_${newSubscriptionId()}`;
    await deliver(app, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, workspaceId }), { id });
    const [row] = await sql<{ payload: { data: Record<string, unknown> } }>(`SELECT payload FROM webhook_events WHERE provider_event_id = :id`, { id });
    expect(row!.payload.data).not.toHaveProperty('billing');
    expect(JSON.stringify(row!.payload)).not.toContain('1 Private Street');
  });
});
