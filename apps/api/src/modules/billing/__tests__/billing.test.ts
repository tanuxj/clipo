import type { WorkspaceRole } from '@clipo/shared-types';
import { QueryTypes } from 'sequelize';
import { getSequelize } from '../../../database/sequelize';
import {
  buildTestApp,
  closeDb,
  configureTestProducts,
  createProject,
  models,
  TEST_PRODUCTS,
  TestClient,
  wsPath,
} from '../../../../test/helpers';
import { deliver, newPaymentId, newSubscriptionId, paymentEvent, subscriptionEvent } from '../../../../test/billing-fixtures';
import request from 'supertest';

const app = buildTestApp();
const sql = <T extends object = Record<string, unknown>>(query: string, replacements: Record<string, unknown> = {}) =>
  getSequelize().query<T>(query, { replacements, type: QueryTypes.SELECT });

beforeAll(configureTestProducts);
afterAll(closeDb);

const PRO = TEST_PRODUCTS['pro:MONTH'];

async function team(roles: WorkspaceRole[]) {
  const owner = await TestClient.register(app, { name: 'Owner' });
  const members: TestClient[] = [];
  for (const role of roles) {
    const c = await TestClient.register(app, { name: role });
    await models().WorkspaceMember.create({ workspaceId: owner.workspaceId, userId: c.user.id, role });
    c.session = { ...c.session!, workspaces: [{ ...c.session!.workspaces[0]!, id: owner.workspaceId }] };
    members.push(c);
  }
  return { owner, members };
}

/** Activates a subscription the only legitimate way: a signed webhook. */
async function subscribe(owner: TestClient, productId: string = PRO, at: Date = new Date()) {
  const subscriptionId = newSubscriptionId();
  const res = await deliver(app, subscriptionEvent('subscription.active', { subscriptionId, productId, workspaceId: owner.workspaceId }, at));
  expect(res.body.status).toBe('processed');
  return subscriptionId;
}

const overview = async (c: TestClient) => (await c.get(wsPath(c, '/billing'))).body.data;

describe('plan catalogue (public)', () => {
  it('lists exactly Basic, Pro and Agency with monthly and yearly prices, and no free plan', async () => {
    const res = await request(app).get('/api/v1/billing/plans'); // no login
    expect(res.status).toBe(200);
    const plans = res.body.data as { code: string; name: string; prices: { interval: string; amountMinor: number; available: boolean }[]; limits: Record<string, unknown> }[];
    expect(plans.map((p) => p.code)).toEqual(['basic', 'pro', 'agency']);
    expect(plans.map((p) => p.name)).toEqual(['Basic', 'Pro', 'Agency']);
    expect(JSON.stringify(res.body).toLowerCase()).not.toContain('free');
    for (const p of plans) {
      expect(p.prices.map((x) => x.interval).sort()).toEqual(['MONTH', 'YEAR']);
      expect(p.prices.every((x) => x.amountMinor > 0 && x.available)).toBe(true);
    }
    const pro = plans.find((p) => p.code === 'pro')!;
    expect(pro.limits).toEqual({ processingMinutes: 300, projects: 25, exportQuality: '1080p', brandKits: 5, teamMembers: 3, storageGb: 100 });
    expect(plans.find((p) => p.code === 'agency')!.limits).toMatchObject({ projects: null, exportQuality: '4k' }); // unlimited projects
  });

  it('does not leak provider product ids', async () => {
    const res = await request(app).get('/api/v1/billing/plans');
    expect(JSON.stringify(res.body)).not.toContain('prod_test');
    expect(JSON.stringify(res.body)).not.toMatch(/product/i);
  });

  it('marks a price unavailable until its provider product is configured', async () => {
    await sql(`UPDATE plan_prices pp SET provider_product_id = NULL FROM plans p WHERE p.id = pp.plan_id AND p.code = 'agency' AND pp.interval = 'YEAR'`);
    try {
      const plans = (await request(app).get('/api/v1/billing/plans')).body.data;
      const agency = plans.find((p: { code: string }) => p.code === 'agency');
      expect(agency.prices.find((x: { interval: string }) => x.interval === 'YEAR').available).toBe(false);
      expect(agency.prices.find((x: { interval: string }) => x.interval === 'MONTH').available).toBe(true);
    } finally {
      await configureTestProducts();
    }
  });
});

describe('billing overview', () => {
  it('shows a brand-new workspace as having no plan (there is no free tier)', async () => {
    const owner = await TestClient.register(app);
    const o = await overview(owner);
    expect(o).toMatchObject({ configured: true, entitled: false, subscription: null, plan: null, checkoutPending: false });
    expect(o.usage.projects).toEqual({ used: 0, reserved: 0, limit: null });
  });

  it('shows plan, limits and real usage after subscribing', async () => {
    const { owner } = await team([]);
    await subscribe(owner);
    await createProject(owner, 'One');
    await createProject(owner, 'Two');
    const o = await overview(owner);
    expect(o.entitled).toBe(true);
    expect(o.plan.limits.projects).toBe(25);
    expect(o.usage).toMatchObject({
      projects: { used: 2, limit: 25 },
      processingMinutes: { used: 0, reserved: 0, limit: 300 },
      teamMembers: { used: 1, limit: 3 },
    });
    expect(o.usage.storageBytes.limit).toBe(100 * 1024 ** 3);
    expect(o.periodStart && o.periodEnd).toBeTruthy();
  });

  it('is visible to every member, including viewers', async () => {
    const { owner, members } = await team(['VIEWER']);
    await subscribe(owner);
    expect((await members[0]!.get(wsPath(members[0]!, '/billing'))).status).toBe(200);
  });
});

describe('checkout', () => {
  it('lets only ADMIN and above start one', async () => {
    const { owner, members } = await team(['VIEWER', 'EDITOR', 'ADMIN']);
    const body = { planCode: 'pro', interval: 'MONTH' };
    expect((await members[0]!.post(wsPath(owner, '/billing/checkout'), body)).status).toBe(403);
    expect((await members[1]!.post(wsPath(owner, '/billing/checkout'), body)).status).toBe(403);
    expect((await members[2]!.post(wsPath(owner, '/billing/checkout'), body)).status).toBe(201);
  });

  it('creates a hosted checkout but does NOT activate anything', async () => {
    const owner = await TestClient.register(app);
    const res = await owner.post(wsPath(owner, '/billing/checkout'), { planCode: 'pro', interval: 'YEAR' });
    expect(res.status).toBe(201);
    expect(res.body.data.checkoutUrl).toMatch(/^https?:\/\//);
    expect(res.body.data.checkoutUrl).toContain('/billing?checkout=return'); // returns to our billing page

    // The browser "completing" checkout changes nothing: only a verified webhook can.
    const o = await overview(owner);
    expect(o).toMatchObject({ entitled: false, subscription: null, checkoutPending: true });
    expect((await owner.post(wsPath(owner, '/projects'), { name: 'Still blocked' })).status).toBe(402);

    const [session] = await sql<{ customer_email: string; status: string }>(`SELECT customer_email, status FROM checkout_sessions WHERE workspace_id = :id`, { id: owner.workspaceId });
    expect(session).toMatchObject({ customer_email: owner.user.email, status: 'CREATED' });
  });

  it('writes an audit record of who started the checkout', async () => {
    const owner = await TestClient.register(app);
    await owner.post(wsPath(owner, '/billing/checkout'), { planCode: 'basic', interval: 'MONTH' });
    const [row] = await sql<{ action: string; actor_id: string; target_id: string }>(`SELECT action, actor_id, target_id FROM audit_logs WHERE workspace_id = :id`, { id: owner.workspaceId });
    expect(row).toMatchObject({ action: 'billing.checkout_created', actor_id: owner.user.id, target_id: 'basic:MONTH' });
  });

  it('refuses unknown plans, unconfigured products and a second subscription', async () => {
    const owner = await TestClient.register(app);
    expect((await owner.post(wsPath(owner, '/billing/checkout'), { planCode: 'free', interval: 'MONTH' })).status).toBe(422);
    expect((await owner.post(wsPath(owner, '/billing/checkout'), { planCode: 'pro', interval: 'WEEK' })).status).toBe(422);

    await sql(`UPDATE plan_prices pp SET provider_product_id = NULL FROM plans p WHERE p.id = pp.plan_id AND p.code = 'basic' AND pp.interval = 'YEAR'`);
    try {
      const unavailable = await owner.post(wsPath(owner, '/billing/checkout'), { planCode: 'basic', interval: 'YEAR' });
      expect(unavailable.status).toBe(409);
      expect(unavailable.body.error.code).toBe('PLAN_UNAVAILABLE');
    } finally {
      await configureTestProducts();
    }

    await subscribe(owner);
    const twice = await owner.post(wsPath(owner, '/billing/checkout'), { planCode: 'agency', interval: 'MONTH' });
    expect(twice.status).toBe(409); // would mean paying twice for one workspace
  });
});

describe('changing plan', () => {
  it('needs a subscription, and refuses a no-op', async () => {
    const owner = await TestClient.register(app);
    expect((await owner.post(wsPath(owner, '/billing/change-plan'), { planCode: 'agency', interval: 'MONTH' })).status).toBe(404);
    await subscribe(owner);
    const same = await owner.post(wsPath(owner, '/billing/change-plan'), { planCode: 'pro', interval: 'MONTH' });
    expect(same.status).toBe(409);
    expect(same.body.error.code).toBe('NO_CHANGE');
  });

  it('requests the change but keeps the old plan until the provider confirms by webhook', async () => {
    const owner = await TestClient.register(app);
    const sub = await subscribe(owner, PRO, new Date(Date.now() - 5000));

    const res = await owner.post(wsPath(owner, '/billing/change-plan'), { planCode: 'agency', interval: 'MONTH' });
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({ status: 'requested' });
    expect((await overview(owner)).plan.code).toBe('pro'); // unchanged: nothing is trusted until the webhook

    await deliver(app, subscriptionEvent('subscription.plan_changed', { subscriptionId: sub, productId: TEST_PRODUCTS['agency:MONTH'], workspaceId: owner.workspaceId }));
    const o = await overview(owner);
    expect(o.plan.code).toBe('agency');
    expect(o.usage.projects.limit).toBeNull();
  });

  it('blocks moving to a smaller plan while usage exceeds its limits, naming why', async () => {
    const owner = await TestClient.register(app);
    await subscribe(owner);
    for (const n of ['a', 'b', 'c', 'd']) await createProject(owner, n); // Basic allows 3
    const res = await owner.post(wsPath(owner, '/billing/change-plan'), { planCode: 'basic', interval: 'MONTH' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PLAN_LIMIT_EXCEEDED');
    expect(res.body.error.details.reasons[0]).toMatch(/4 projects; Basic allows 3/);
  });

  it('needs an active subscription, not one that is on hold', async () => {
    const owner = await TestClient.register(app);
    const sub = newSubscriptionId();
    await deliver(app, subscriptionEvent('subscription.on_hold', { subscriptionId: sub, productId: PRO, status: 'on_hold', workspaceId: owner.workspaceId }));
    const res = await owner.post(wsPath(owner, '/billing/change-plan'), { planCode: 'agency', interval: 'MONTH' });
    expect(res.status).toBe(409);
  });

  it('is limited to admins', async () => {
    const { owner, members } = await team(['EDITOR']);
    await subscribe(owner);
    expect((await members[0]!.post(wsPath(owner, '/billing/change-plan'), { planCode: 'agency', interval: 'MONTH' })).status).toBe(403);
  });
});

describe('cancel and resume', () => {
  it('cancels at the end of the period (access continues) and can be withdrawn', async () => {
    const owner = await TestClient.register(app);
    await subscribe(owner);

    const cancelled = await owner.post(wsPath(owner, '/billing/cancel'));
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({ status: 'ACTIVE', cancelAtPeriodEnd: true });
    const o = await overview(owner);
    expect(o.entitled).toBe(true); // paid period still running
    expect(o.subscription.cancelAtPeriodEnd).toBe(true);

    const resumed = await owner.post(wsPath(owner, '/billing/resume'));
    expect(resumed.body.data.cancelAtPeriodEnd).toBe(false);

    const actions = (await sql<{ action: string }>(`SELECT action FROM audit_logs WHERE workspace_id = :id ORDER BY created_at`, { id: owner.workspaceId })).map((r) => r.action);
    expect(actions).toEqual(['billing.cancellation_scheduled', 'billing.cancellation_withdrawn']);
  });

  it('needs a subscription and an admin', async () => {
    const { owner, members } = await team(['EDITOR']);
    expect((await owner.post(wsPath(owner, '/billing/cancel'))).status).toBe(404);
    await subscribe(owner);
    expect((await members[0]!.post(wsPath(owner, '/billing/cancel'))).status).toBe(403);
  });
});

describe('portal and refresh', () => {
  it('opens the provider customer portal for the workspace billing account', async () => {
    const owner = await TestClient.register(app);
    expect((await owner.post(wsPath(owner, '/billing/portal'))).status).toBe(404); // no billing account yet
    await subscribe(owner);
    const res = await owner.post(wsPath(owner, '/billing/portal'));
    expect(res.status).toBe(200);
    expect(res.body.data.url).toMatch(/^https:\/\//);
  });

  it('reads the provider state on demand, for a delayed webhook', async () => {
    const owner = await TestClient.register(app);
    expect((await owner.post(wsPath(owner, '/billing/refresh'))).status).toBe(404);
    await subscribe(owner);
    const res = await owner.post(wsPath(owner, '/billing/refresh'));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', planCode: 'pro' });
  });
});

describe('payment history and invoices', () => {
  it('is visible to admins only', async () => {
    const { owner, members } = await team(['EDITOR', 'ADMIN']);
    expect((await members[0]!.get(wsPath(owner, '/billing/payments'))).status).toBe(403);
    expect((await members[1]!.get(wsPath(owner, '/billing/payments'))).status).toBe(200);
  });

  it('paginates and returns newest first', async () => {
    const owner = await TestClient.register(app);
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) {
      await deliver(app, paymentEvent('payment.succeeded', { paymentId: newPaymentId(), workspaceId: owner.workspaceId, amountMinor: 1000 + i }, new Date(t0 + i * 1000)));
    }
    const page1 = (await owner.get(wsPath(owner, '/billing/payments?pageSize=2'))).body.data;
    expect(page1).toMatchObject({ total: 3, page: 1, pageSize: 2 });
    expect(page1.items).toHaveLength(2);
    expect((await owner.get(wsPath(owner, '/billing/payments?pageSize=2&page=2'))).body.data.items).toHaveLength(1);
  });

  it('streams an invoice PDF for a succeeded payment only', async () => {
    const owner = await TestClient.register(app);
    const ok = newPaymentId();
    const bad = newPaymentId();
    await deliver(app, paymentEvent('payment.succeeded', { paymentId: ok, workspaceId: owner.workspaceId }));
    await deliver(app, paymentEvent('payment.failed', { paymentId: bad, workspaceId: owner.workspaceId }));
    const items = (await owner.get(wsPath(owner, '/billing/payments'))).body.data.items as { id: string; status: string }[];
    const succeeded = items.find((i) => i.status === 'SUCCEEDED')!;
    const failed = items.find((i) => i.status === 'FAILED')!;

    const pdf = await owner.agent.get(`/api/v1${wsPath(owner, `/billing/payments/${succeeded.id}/invoice`)}`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.headers['content-disposition']).toContain('attachment');
    expect((pdf.body as Buffer).toString().startsWith('%PDF')).toBe(true);

    const none = await owner.get(wsPath(owner, `/billing/payments/${failed.id}/invoice`));
    expect(none.status).toBe(409);
    expect((await owner.get(wsPath(owner, '/billing/payments/not-a-uuid/invoice'))).status).toBe(422);
  });
});

describe('tenant isolation', () => {
  it("never exposes or lets another workspace act on someone else's billing", async () => {
    const a = await TestClient.register(app);
    const b = await TestClient.register(app);
    await subscribe(a);
    const payId = newPaymentId();
    await deliver(app, paymentEvent('payment.succeeded', { paymentId: payId, workspaceId: a.workspaceId }));
    const [payment] = (await a.get(wsPath(a, '/billing/payments'))).body.data.items;

    const aws = a.workspaceId;
    for (const res of [
      await b.get(`/workspaces/${aws}/billing`),
      await b.get(`/workspaces/${aws}/billing/payments`),
      await b.get(`/workspaces/${aws}/billing/payments/${payment.id}/invoice`),
      await b.post(`/workspaces/${aws}/billing/checkout`, { planCode: 'pro', interval: 'MONTH' }),
      await b.post(`/workspaces/${aws}/billing/cancel`),
      await b.post(`/workspaces/${aws}/billing/portal`),
      await b.post(`/workspaces/${aws}/billing/change-plan`, { planCode: 'agency', interval: 'MONTH' }),
      // Own workspace id, but A's payment id:
      await b.get(wsPath(b, `/billing/payments/${payment.id}/invoice`)),
    ]) {
      expect(res.status).toBe(404);
    }
    expect((await a.get(wsPath(a, '/billing'))).body.data.subscription.status).toBe('ACTIVE');
  });

  it('requires a login for everything except the plan catalogue', async () => {
    const a = await TestClient.register(app);
    const anon = new TestClient(app);
    expect((await anon.get(wsPath(a, '/billing'))).status).toBe(401);
    expect((await request(app).get('/api/v1/billing/plans')).status).toBe(200);
  });
});

describe('when billing is not configured', () => {
  const unconfigured = buildTestApp({ PAYMENTS_MODE: 'live', DODO_API_KEY: '', DODO_WEBHOOK_SECRET: '' });

  it('still serves plans and reports it plainly, but refuses to sell or accept webhooks', async () => {
    const owner = await TestClient.register(unconfigured);
    expect((await request(unconfigured).get('/api/v1/billing/plans')).status).toBe(200);
    expect((await overview(owner)).configured).toBe(false);

    const checkout = await owner.post(wsPath(owner, '/billing/checkout'), { planCode: 'pro', interval: 'MONTH' });
    expect(checkout.status).toBe(503);
    expect(checkout.body.error.code).toBe('BILLING_NOT_CONFIGURED');

    const hook = await deliver(unconfigured, subscriptionEvent('subscription.active', { subscriptionId: newSubscriptionId(), productId: PRO, workspaceId: owner.workspaceId }));
    expect(hook.status).toBe(503);
    expect((await owner.post(wsPath(owner, '/projects'), { name: 'Locked' })).status).toBe(402); // fails closed
  });
});
