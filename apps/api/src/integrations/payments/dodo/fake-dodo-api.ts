import type { DodoApi } from './dodo-api';
import type { DodoSubscription } from './dodo-mappers';

/**
 * In-memory stand-in for Dodo's HTTP API, for local development and browser tests only
 * (`PAYMENTS_MODE=fake`; refused in production). It does not talk to any payment network.
 * Webhook signature verification is NOT faked: events must still be signed with the configured secret.
 *
 * Subscriptions "exist" once a signed subscription webhook has been received (see `remember`), which is
 * how the real flow works too: the provider tells us about subscriptions, we don't invent them.
 */
export class FakeDodoApi implements DodoApi {
  private readonly subscriptions_ = new Map<string, DodoSubscription>();
  private sessions = 0;

  remember(subscription: DodoSubscription): void {
    this.subscriptions_.set(subscription.subscription_id, structuredClone(subscription));
  }

  private get(id: string): DodoSubscription {
    const sub = this.subscriptions_.get(id);
    if (!sub) throw Object.assign(new Error(`Fake Dodo: unknown subscription ${id}`), { status: 404 });
    return sub;
  }

  checkoutSessions: DodoApi['checkoutSessions'] = {
    create: async (body) => {
      const sessionId = `cks_fake_${++this.sessions}_${Date.now().toString(36)}`;
      const returnUrl = body.return_url ?? 'http://localhost:3000/billing';
      return {
        session_id: sessionId,
        checkout_url: `${returnUrl}${returnUrl.includes('?') ? '&' : '?'}fake_session=${sessionId}`,
      } as Awaited<ReturnType<DodoApi['checkoutSessions']['create']>>;
    },
  };

  subscriptions: DodoApi['subscriptions'] = {
    retrieve: async (id) => structuredClone(this.get(id)),
    update: async (id, body) => {
      const sub = this.get(id);
      if (body.cancel_at_next_billing_date !== undefined && body.cancel_at_next_billing_date !== null) {
        sub.cancel_at_next_billing_date = body.cancel_at_next_billing_date;
      }
      return structuredClone(sub);
    },
    // A real plan change is confirmed by a later `subscription.plan_changed` webhook, not by this response.
    changePlan: async (id) => {
      this.get(id);
      return {};
    },
  };

  customers: DodoApi['customers'] = {
    customerPortal: { create: async (customerId) => ({ link: `https://portal.fake-dodo.invalid/${customerId}` }) },
  };

  invoices: DodoApi['invoices'] = {
    payments: {
      retrieve: async (paymentId) =>
        new Response(`%PDF-1.4\n% fake invoice for ${paymentId}\n`, { headers: { 'content-type': 'application/pdf' } }),
    },
  };
}
