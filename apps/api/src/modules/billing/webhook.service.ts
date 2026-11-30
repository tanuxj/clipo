import type { Sequelize, Transaction } from 'sequelize';
import { getLogger } from '../../common/logger/logger';
import type { PaymentProvider, ProviderEvent } from '../../integrations/payments/payment-provider';
import { WebhookVerificationError } from '../../integrations/payments/payment-provider';
import type { BillingRepository } from './billing.repository';
import { NonRetryableWebhookError } from './billing.types';
import type { SubscriptionSyncService } from './subscription-sync.service';

export type WebhookResult = { status: 'processed' | 'ignored' | 'duplicate' | 'needs_review' };

type Outcome = 'applied' | 'stale' | 'ignored';

/** Removes the billing address from stored payloads: not needed to operate, and it is personal data. */
function sanitize(payload: unknown): unknown {
  if (payload && typeof payload === 'object') {
    const clone = structuredClone(payload) as { data?: Record<string, unknown> };
    if (clone.data && typeof clone.data === 'object') delete clone.data.billing;
    return clone;
  }
  return payload;
}

/**
 * Receives provider webhooks (spec section 9):
 *  - verifies the signature against the RAW body (anything unverifiable is rejected before it is stored);
 *  - persists each delivery id once, so redeliveries are acknowledged without being applied twice;
 *  - applies subscription/payment/refund changes idempotently, ignoring events older than the stored state;
 *  - returns an error (so the provider retries) for transient problems, e.g. a payment that arrives before its
 *    subscription, and 200 for problems retrying cannot fix, which are stored as FAILED for a human.
 */
export class WebhookService {
  private readonly logger = getLogger().child({ component: 'billing-webhooks' });

  constructor(
    private readonly sequelize: Sequelize,
    private readonly billing: BillingRepository,
    private readonly sync: SubscriptionSyncService,
    private readonly provider: PaymentProvider,
  ) {}

  async handle(rawBody: string, headers: Record<string, string>): Promise<WebhookResult> {
    const event = this.provider.verifyWebhook(rawBody, headers); // throws WebhookVerificationError
    if (!event.id) throw new WebhookVerificationError('Missing webhook id');

    const delivery = await this.billing.recordWebhook({
      provider: this.provider.name,
      providerEventId: event.id,
      type: event.type,
      payload: sanitize(JSON.parse(rawBody)),
      occurredAt: event.occurredAt,
    });
    if (!delivery.isNew && (delivery.status === 'PROCESSED' || delivery.status === 'IGNORED')) {
      return { status: 'duplicate' };
    }

    try {
      const outcome = await this.sequelize.transaction((tx) => this.process(event, tx));
      if (outcome === 'applied') {
        await this.billing.markWebhook(delivery.id, 'PROCESSED');
        return { status: 'processed' };
      }
      await this.billing.markWebhook(delivery.id, 'IGNORED', outcome === 'stale' ? 'Older than the stored state; ignored' : undefined);
      return { status: 'ignored' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.billing.markWebhook(delivery.id, 'FAILED', message);
      if (err instanceof NonRetryableWebhookError) {
        this.logger.error({ eventId: event.id, type: event.type, message }, 'webhook needs manual review');
        return { status: 'needs_review' };
      }
      this.logger.warn({ eventId: event.id, type: event.type, message }, 'webhook processing failed; provider will retry');
      throw err;
    }
  }

  private async process(event: ProviderEvent, tx: Transaction): Promise<Outcome> {
    switch (event.kind) {
      case 'ignored':
        return 'ignored';

      case 'subscription': {
        const result = await this.sync.applySnapshot(event.subscription, event.occurredAt, tx);
        return result.applied ? 'applied' : 'stale';
      }

      case 'payment': {
        const p = event.payment;
        const existing = await this.billing.findPaymentWorkspace(p.providerPaymentId, tx);
        const workspaceId =
          existing?.workspaceId ??
          (await this.sync.resolveWorkspace(
            { providerSubscriptionId: p.providerSubscriptionId, metadata: p.metadata, customerEmail: null },
            tx,
          ));
        // Payments often arrive just before their subscription. Fail (retryably) rather than lose the record.
        if (!workspaceId) throw new Error(`Payment ${p.providerPaymentId} arrived before its subscription is known; will retry`);
        const saved = await this.billing.savePayment({ workspaceId, payment: p, eventAt: event.occurredAt }, tx);
        return saved ? 'applied' : 'stale';
      }

      case 'refund': {
        if (event.refund.status !== 'succeeded') return 'ignored';
        const payment = await this.billing.findPaymentWorkspace(event.refund.providerPaymentId, tx);
        if (!payment) throw new Error(`Refund ${event.refund.providerRefundId} arrived before its payment is known; will retry`);
        const amount = event.refund.amountMinor ?? (event.refund.isPartial ? null : payment.amountMinor);
        if (amount === null) throw new NonRetryableWebhookError(`Partial refund ${event.refund.providerRefundId} has no amount; needs manual review.`);
        await this.billing.applyRefund(event.refund.providerPaymentId, event.refund.providerRefundId, amount, tx);
        return 'applied';
      }
    }
  }
}
