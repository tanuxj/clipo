import type {
  BillingInterval,
  PaymentRecordStatus,
  PlanCode,
  PlanLimitsDto,
  SubscriptionStatus,
} from '@clipo/shared-types';

export interface PlanPriceRecord {
  id: string;
  planId: string;
  planCode: PlanCode;
  planName: string;
  interval: BillingInterval;
  amountMinor: number;
  currency: string;
  providerProductId: string | null;
}

export interface PlanRecord {
  id: string;
  code: PlanCode;
  name: string;
  description: string;
  limits: PlanLimitsDto;
  prices: PlanPriceRecord[];
}

export interface SubscriptionRecord {
  id: string;
  workspaceId: string;
  planId: string;
  planCode: PlanCode;
  planName: string;
  interval: BillingInterval;
  status: SubscriptionStatus;
  providerSubscriptionId: string;
  providerCustomerId: string | null;
  customerEmail: string | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cancelledAt: Date | null;
  lastEventAt: Date;
  createdAt: Date;
}

export interface PaymentRecord {
  id: string;
  workspaceId: string;
  providerPaymentId: string;
  status: PaymentRecordStatus;
  amountMinor: number;
  refundedMinor: number;
  currency: string;
  createdAt: Date;
}

/** Statuses during which a workspace still holds (and pays for) a subscription. */
export const LIVE_STATUSES: SubscriptionStatus[] = ['ACTIVE', 'PAST_DUE', 'ON_HOLD', 'PAUSED'];

/** Statuses that grant access to paid features. ON_HOLD (payment failed) and PAUSED do not. */
export const ENTITLED_STATUSES: SubscriptionStatus[] = ['ACTIVE', 'PAST_DUE'];

/**
 * A processing failure that retrying can never fix (e.g. an unknown product, or a second live subscription
 * for one workspace). The event is stored as FAILED for a human, and the provider is told 200 so it stops redelivering.
 */
export class NonRetryableWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableWebhookError';
  }
}
