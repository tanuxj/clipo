import type { Sequelize, Transaction } from 'sequelize';
import { getLogger } from '../../common/logger/logger';
import type { NormalizedSubscription } from '../../integrations/payments/payment-provider';
import type { BillingRepository } from './billing.repository';
import { NonRetryableWebhookError } from './billing.types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** How long an open checkout may be used to attribute a subscription that arrived without metadata. */
const CHECKOUT_FALLBACK_HOURS = 48;

export type SyncOutcome = { applied: true; workspaceId: string } | { applied: false; reason: 'stale' };

/**
 * Turns a provider subscription snapshot into our subscription row. Used for webhooks and for reading the
 * provider's state directly. This is the ONLY place a subscription becomes active: never the browser's
 * "success" page.
 */
export class SubscriptionSyncService {
  private readonly logger = getLogger().child({ component: 'billing-sync' });

  constructor(
    private readonly sequelize: Sequelize,
    private readonly billing: BillingRepository,
  ) {}

  /** Resolves which workspace a payment or subscription belongs to, without trusting anything unchecked. */
  async resolveWorkspace(
    input: { providerSubscriptionId?: string | null; metadata: Record<string, string>; customerEmail: string | null; providerProductId?: string },
    tx: Transaction,
  ): Promise<string | null> {
    if (input.providerSubscriptionId) {
      const existing = await this.billing.findSubscriptionByProviderId(input.providerSubscriptionId, tx);
      if (existing) return existing.workspaceId; // what we already know always wins over event metadata
    }
    const fromMetadata = input.metadata.workspace_id;
    if (fromMetadata && UUID.test(fromMetadata) && (await this.billing.workspaceExists(fromMetadata, tx))) return fromMetadata;

    // Dodo documents `metadata` on subscriptions but does not state that checkout metadata is copied onto
    // them. If it is missing, attribute only when exactly one recent open checkout matches; otherwise refuse.
    if (input.customerEmail && input.providerProductId) {
      const candidates = await this.billing.findOpenCheckoutWorkspaces(input.customerEmail, input.providerProductId, CHECKOUT_FALLBACK_HOURS, tx);
      if (candidates.length === 1) {
        this.logger.warn({ providerSubscriptionId: input.providerSubscriptionId }, 'subscription had no workspace metadata; matched by open checkout');
        return candidates[0]!;
      }
    }
    return null;
  }

  async applySnapshot(snapshot: NormalizedSubscription, eventAt: Date, tx: Transaction): Promise<SyncOutcome> {
    const workspaceId = await this.resolveWorkspace(
      {
        providerSubscriptionId: snapshot.providerSubscriptionId,
        metadata: snapshot.metadata,
        customerEmail: snapshot.customerEmail,
        providerProductId: snapshot.providerProductId,
      },
      tx,
    );
    if (!workspaceId) {
      throw new NonRetryableWebhookError(`Cannot link subscription ${snapshot.providerSubscriptionId} to a workspace (no usable metadata or unique open checkout).`);
    }

    // The product decides plan and interval; an unknown product is never guessed at.
    const price = await this.billing.findPriceByProduct(snapshot.providerProductId, tx);
    if (!price) {
      throw new NonRetryableWebhookError(`Subscription ${snapshot.providerSubscriptionId} uses product ${snapshot.providerProductId}, which is not configured for any plan.`);
    }

    const saved = await this.billing.saveSubscription({ workspaceId, planId: price.planId, interval: price.interval, snapshot, eventAt }, tx);
    if (!saved) return { applied: false, reason: 'stale' };
    if (snapshot.status === 'ACTIVE') await this.billing.completeCheckouts(workspaceId, tx);
    return { applied: true, workspaceId };
  }

  /** Convenience for callers outside an existing transaction (manual refresh, cancel, resume). */
  apply(snapshot: NormalizedSubscription, eventAt: Date): Promise<SyncOutcome> {
    return this.sequelize.transaction((tx) => this.applySnapshot(snapshot, eventAt, tx));
  }
}
