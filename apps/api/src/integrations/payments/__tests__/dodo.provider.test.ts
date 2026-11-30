import DodoPayments from 'dodopayments';
import { Webhook } from 'standardwebhooks';
import { TEST_WEBHOOK_SECRET } from '../../../../test/setup-env';
import { subscriptionEvent } from '../../../../test/billing-fixtures';
import type { DodoApi } from '../dodo/dodo-api';
import { createDodoProvider, DodoPaymentProvider } from '../dodo/dodo.provider';
import { mapEvent, mapSubscription, type DodoSubscription, type DodoWebhookEvent } from '../dodo/dodo-mappers';
import { compareProduct } from '../../../modules/billing/billing-check';
import { PaymentProviderError, WebhookVerificationError } from '../payment-provider';

/** A DodoApi that records every call so tests can assert exactly what Clipo would send to Dodo. */
function recordingApi() {
  const calls: { op: string; args: unknown[] }[] = [];
  const record = (op: string, result: unknown) => async (...args: unknown[]) => {
    calls.push({ op, args });
    return result;
  };
  const subscription = subscriptionEvent('subscription.active', { subscriptionId: 'sub_1', productId: 'prod_pro', workspaceId: 'ws' }).data;
  const api = {
    checkoutSessions: { create: record('checkout.create', { session_id: 'cks_1', checkout_url: 'https://checkout.example/cks_1' }) },
    subscriptions: {
      retrieve: record('sub.retrieve', subscription),
      update: record('sub.update', { ...subscription, cancel_at_next_billing_date: true }),
      changePlan: record('sub.changePlan', {}),
    },
    customers: { customerPortal: { create: record('portal.create', { link: 'https://portal.example/x' }) } },
    invoices: { payments: { retrieve: record('invoice.retrieve', new Response('%PDF-1.4 test', { headers: { 'content-type': 'application/pdf' } })) } },
  } as unknown as DodoApi;
  return { api, calls };
}

const verifyWith = (secret: string) => (body: string, headers: Record<string, string>) =>
  new DodoPayments({ bearerToken: 'x', webhookKey: secret }).webhooks.unwrap(body, { headers, key: secret });

describe('requests sent to Dodo', () => {
  it('creates a checkout for one product with the customer, return URL and workspace metadata', async () => {
    const { api, calls } = recordingApi();
    const provider = new DodoPaymentProvider(api, verifyWith(TEST_WEBHOOK_SECRET));
    const out = await provider.createCheckout({
      providerProductId: 'prod_pro',
      customerEmail: 'a@b.test',
      customerName: 'Ada',
      metadata: { workspace_id: 'ws-1' },
      returnUrl: 'https://app.example/billing?checkout=return',
    });
    expect(out).toEqual({ sessionId: 'cks_1', checkoutUrl: 'https://checkout.example/cks_1' });
    expect(calls[0]!.args[0]).toEqual({
      product_cart: [{ product_id: 'prod_pro', quantity: 1 }],
      customer: { email: 'a@b.test', name: 'Ada' },
      return_url: 'https://app.example/billing?checkout=return',
      metadata: { workspace_id: 'ws-1' },
    });
  });

  it('changes plan with the target product, quantity 1 and an explicit proration mode', async () => {
    const { api, calls } = recordingApi();
    await new DodoPaymentProvider(api, verifyWith(TEST_WEBHOOK_SECRET)).changePlan('sub_1', 'prod_agency');
    expect(calls[0]).toEqual({ op: 'sub.changePlan', args: ['sub_1', { product_id: 'prod_agency', quantity: 1, proration_billing_mode: 'prorated_immediately' }] });
  });

  it('schedules and withdraws cancellation at period end (never an immediate cancel)', async () => {
    const { api, calls } = recordingApi();
    const provider = new DodoPaymentProvider(api, verifyWith(TEST_WEBHOOK_SECRET));
    const snap = await provider.setCancelAtPeriodEnd('sub_1', true);
    await provider.setCancelAtPeriodEnd('sub_1', false);
    expect(calls[0]!.args).toEqual(['sub_1', { cancel_at_next_billing_date: true }]);
    expect(calls[1]!.args).toEqual(['sub_1', { cancel_at_next_billing_date: false }]);
    expect(snap.cancelAtPeriodEnd).toBe(true);
    expect(JSON.stringify(calls)).not.toContain('"status"'); // no status override
  });

  it('opens the customer portal and streams the invoice PDF', async () => {
    const { api } = recordingApi();
    const provider = new DodoPaymentProvider(api, verifyWith(TEST_WEBHOOK_SECRET));
    expect(await provider.createPortalSession('cus_1')).toEqual({ url: 'https://portal.example/x' });
    const invoice = await provider.getInvoice('pay_1');
    expect(invoice.contentType).toBe('application/pdf');
    const chunks: Buffer[] = [];
    for await (const c of invoice.body) chunks.push(Buffer.from(c as Uint8Array));
    expect(Buffer.concat(chunks).toString()).toBe('%PDF-1.4 test');
  });

  it('turns SDK failures into a provider error carrying the HTTP status but a safe message', async () => {
    const api = {
      ...recordingApi().api,
      subscriptions: {
        changePlan: async () => {
          throw DodoPayments.APIError.generate(422, { message: 'secret internal detail' }, 'x', new Headers());
        },
      },
    } as unknown as DodoApi;
    const err = await new DodoPaymentProvider(api, verifyWith(TEST_WEBHOOK_SECRET)).changePlan('sub_1', 'p').catch((e) => e);
    expect(err).toBeInstanceOf(PaymentProviderError);
    expect(err.status).toBe(422);
    expect(err.message).not.toContain('secret internal detail');
  });

  it('refuses a checkout the provider returns without a URL', async () => {
    const api = { ...recordingApi().api, checkoutSessions: { create: async () => ({ session_id: 'cks_x' }) } } as unknown as DodoApi;
    await expect(
      new DodoPaymentProvider(api, verifyWith(TEST_WEBHOOK_SECRET)).createCheckout({ providerProductId: 'p', customerEmail: 'a@b.c', customerName: 'A', metadata: {}, returnUrl: 'https://x' }),
    ).rejects.toBeInstanceOf(PaymentProviderError);
  });
});

describe('real SDK client', () => {
  it('structurally satisfies the narrow API the adapter depends on, and signs against the right base URL', () => {
    const provider = createDodoProvider({ DODO_API_KEY: 'sk_test_x', DODO_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET, DODO_ENVIRONMENT: 'test_mode' });
    expect(provider.name).toBe('dodo');
    const client = new DodoPayments({ bearerToken: 'x', environment: 'test_mode' });
    expect(client.baseURL).toBe('https://test.dodopayments.com');
    expect(new DodoPayments({ bearerToken: 'x', environment: 'live_mode' }).baseURL).toBe('https://live.dodopayments.com');
  });
});

describe('webhook verification and mapping', () => {
  const provider = new DodoPaymentProvider(recordingApi().api, verifyWith(TEST_WEBHOOK_SECRET));
  const sign = (event: object, id = 'msg_1', at = new Date()) => {
    const body = JSON.stringify(event);
    return {
      body,
      headers: {
        'webhook-id': id,
        'webhook-timestamp': String(Math.floor(at.getTime() / 1000)),
        'webhook-signature': new Webhook(TEST_WEBHOOK_SECRET).sign(id, at, body),
      },
    };
  };

  it('verifies and normalizes a subscription event', () => {
    const { body, headers } = sign(subscriptionEvent('subscription.renewed', { subscriptionId: 'sub_9', productId: 'prod_pro', workspaceId: 'ws-9', cancelAtPeriodEnd: true }));
    const event = provider.verifyWebhook(body, headers);
    expect(event).toMatchObject({ kind: 'subscription', id: 'msg_1', type: 'subscription.renewed' });
    if (event.kind !== 'subscription') throw new Error('unreachable');
    expect(event.subscription).toMatchObject({
      providerSubscriptionId: 'sub_9',
      providerProductId: 'prod_pro',
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
      metadata: { workspace_id: 'ws-9' },
    });
    expect(event.subscription.currentPeriodStart).toBeInstanceOf(Date);
    expect(event.subscription.currentPeriodEnd!.getTime()).toBeGreaterThan(event.subscription.currentPeriodStart!.getTime());
  });

  it('rejects bad signatures without revealing why', () => {
    const { body, headers } = sign(subscriptionEvent('subscription.active', { subscriptionId: 's', productId: 'p' }));
    expect(() => provider.verifyWebhook(body + ' ', headers)).toThrow(WebhookVerificationError);
    expect(() => provider.verifyWebhook(body, { ...headers, 'webhook-signature': 'v1,AAAA' })).toThrow(WebhookVerificationError);
    expect(() => provider.verifyWebhook(body, {})).toThrow(WebhookVerificationError);
    try {
      provider.verifyWebhook(body, {});
    } catch (e) {
      expect((e as Error).message).toBe('Invalid webhook signature');
    }
  });

  it('maps every documented Dodo subscription status', () => {
    const base = subscriptionEvent('subscription.active', { subscriptionId: 's', productId: 'p' }).data as unknown as DodoSubscription;
    const expected: Record<string, string> = {
      pending: 'PENDING', active: 'ACTIVE', past_due: 'PAST_DUE', on_hold: 'ON_HOLD',
      paused: 'PAUSED', cancelled: 'CANCELLED', failed: 'FAILED', expired: 'EXPIRED',
    };
    for (const [provider, ours] of Object.entries(expected)) {
      expect(mapSubscription({ ...base, status: provider as DodoSubscription['status'] }).status).toBe(ours);
    }
  });

  it('carries unrelated event types as ignored, not as errors', () => {
    const event = { business_id: 'b', type: 'license_key.created', timestamp: new Date().toISOString(), data: {} } as unknown as DodoWebhookEvent;
    expect(mapEvent('msg', event)).toMatchObject({ kind: 'ignored', type: 'license_key.created' });
  });
});

describe('billing:check product comparison', () => {
  const price = { amountMinor: 4900, currency: 'USD', interval: 'MONTH' as const };
  const product = (over: object = {}) => ({
    is_recurring: true,
    price: { type: 'recurring_price', price: 4900, currency: 'USD', payment_frequency_count: 1, payment_frequency_interval: 'Month', ...over },
  });

  it('accepts a product whose price, currency and interval match', () => {
    expect(compareProduct(price, product())).toEqual([]);
  });

  it('reports each kind of mismatch so a wrong product id is caught before customers pay', () => {
    expect(compareProduct(price, product({ price: 5900 }))[0]).toMatch(/price differs/);
    expect(compareProduct(price, product({ currency: 'EUR' }))[0]).toMatch(/currency differs/);
    expect(compareProduct(price, product({ payment_frequency_interval: 'Year' }))[0]).toMatch(/interval differs/);
    expect(compareProduct({ ...price, interval: 'YEAR' }, product())[0]).toMatch(/interval differs/);
    expect(compareProduct(price, { is_recurring: false, price: { type: 'one_time_price' } })[0]).toMatch(/not a recurring subscription/);
  });
});
