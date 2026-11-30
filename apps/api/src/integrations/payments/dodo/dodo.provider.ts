import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import DodoPayments from 'dodopayments';
import type { Env } from '../../../config/env';
import {
  PaymentProviderError,
  WebhookVerificationError,
  type CheckoutRequest,
  type InvoiceFile,
  type NormalizedSubscription,
  type PaymentProvider,
  type ProviderEvent,
} from '../payment-provider';
import type { DodoApi } from './dodo-api';
import { mapEvent, mapSubscription, type DodoWebhookEvent } from './dodo-mappers';

type DodoEnv = Pick<Env, 'DODO_API_KEY' | 'DODO_WEBHOOK_SECRET' | 'DODO_ENVIRONMENT'>;

const STANDARD_WEBHOOK_HEADERS = ['webhook-id', 'webhook-timestamp', 'webhook-signature'] as const;

/** Adapter between Clipo's billing module and Dodo Payments. Nothing outside this folder knows Dodo's shapes. */
export class DodoPaymentProvider implements PaymentProvider {
  readonly name = 'dodo';

  constructor(
    private readonly api: DodoApi,
    /** Verifies a signed body and returns the parsed event; throws on any signature or timestamp problem. */
    private readonly verify: (rawBody: string, headers: Record<string, string>) => DodoWebhookEvent,
  ) {}

  async createCheckout(request: CheckoutRequest): Promise<{ sessionId: string; checkoutUrl: string }> {
    const session = await this.call('create checkout', () =>
      this.api.checkoutSessions.create({
        product_cart: [{ product_id: request.providerProductId, quantity: 1 }],
        customer: { email: request.customerEmail, name: request.customerName },
        return_url: request.returnUrl,
        metadata: request.metadata,
      }),
    );
    if (!session.checkout_url) throw new PaymentProviderError('Dodo returned no checkout URL');
    return { sessionId: session.session_id, checkoutUrl: session.checkout_url };
  }

  async changePlan(providerSubscriptionId: string, providerProductId: string): Promise<void> {
    await this.call('change plan', () =>
      this.api.subscriptions.changePlan(providerSubscriptionId, {
        product_id: providerProductId,
        quantity: 1,
        // Bill the difference now; the resulting state still arrives via webhook.
        proration_billing_mode: 'prorated_immediately',
      }),
    );
  }

  async setCancelAtPeriodEnd(providerSubscriptionId: string, cancel: boolean): Promise<NormalizedSubscription> {
    const updated = await this.call('update subscription', () =>
      this.api.subscriptions.update(providerSubscriptionId, { cancel_at_next_billing_date: cancel }),
    );
    return mapSubscription(updated);
  }

  async getSubscription(providerSubscriptionId: string): Promise<NormalizedSubscription> {
    return mapSubscription(await this.call('retrieve subscription', () => this.api.subscriptions.retrieve(providerSubscriptionId)));
  }

  async createPortalSession(providerCustomerId: string): Promise<{ url: string }> {
    const session = await this.call('create portal session', () => this.api.customers.customerPortal.create(providerCustomerId));
    return { url: session.link };
  }

  async getInvoice(providerPaymentId: string): Promise<InvoiceFile> {
    const res = await this.call('retrieve invoice', () => this.api.invoices.payments.retrieve(providerPaymentId));
    if (!res.body) throw new PaymentProviderError('Dodo returned an empty invoice');
    return {
      contentType: res.headers.get('content-type') ?? 'application/pdf',
      body: Readable.fromWeb(res.body as unknown as WebReadableStream),
    };
  }

  verifyWebhook(rawBody: string, headers: Record<string, string>): ProviderEvent {
    // Only the three Standard Webhooks headers matter; pass exactly those, lower-cased.
    const signed: Record<string, string> = {};
    for (const name of STANDARD_WEBHOOK_HEADERS) {
      const value = headers[name];
      if (value) signed[name] = value;
    }
    let event: DodoWebhookEvent;
    try {
      event = this.verify(rawBody, signed);
    } catch (err) {
      // Never leak why verification failed beyond "invalid"; the cause is kept for server logs.
      throw Object.assign(new WebhookVerificationError(), { cause: err });
    }
    return mapEvent(signed['webhook-id'] ?? '', event);
  }

  private async call<T>(operation: string, fn: () => PromiseLike<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const status = err instanceof DodoPayments.APIError ? err.status : undefined;
      throw new PaymentProviderError(`Dodo ${operation} failed${status ? ` (HTTP ${status})` : ''}`, status, err);
    }
  }
}

/** Real SDK client for API calls; the same client verifies webhooks against the signing secret. */
export function createDodoClient(env: DodoEnv): DodoPayments {
  return new DodoPayments({
    bearerToken: env.DODO_API_KEY || 'webhook-verification-only',
    webhookKey: env.DODO_WEBHOOK_SECRET || null,
    environment: env.DODO_ENVIRONMENT,
    maxRetries: 2,
    timeout: 20_000,
  });
}

export function createDodoProvider(env: DodoEnv, api?: DodoApi): DodoPaymentProvider {
  const client = createDodoClient(env);
  return new DodoPaymentProvider(api ?? client, (body, headers) =>
    client.webhooks.unwrap(body, { headers, key: env.DODO_WEBHOOK_SECRET }),
  );
}
