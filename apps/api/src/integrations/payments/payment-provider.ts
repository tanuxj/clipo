import type { Readable } from 'node:stream';
import type { PaymentRecordStatus, SubscriptionStatus } from '@clipo/shared-types';

/**
 * Provider-neutral billing contract (spec section 9: payment logic stays out of controllers and
 * business modules). Dodo is the only implementation; everything Dodo-shaped is mapped to these
 * types inside `integrations/payments/dodo`.
 */

export interface NormalizedSubscription {
  providerSubscriptionId: string;
  providerCustomerId: string | null;
  customerEmail: string | null;
  providerProductId: string;
  status: SubscriptionStatus;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cancelledAt: Date | null;
  metadata: Record<string, string>;
}

export interface NormalizedPayment {
  providerPaymentId: string;
  providerSubscriptionId: string | null;
  status: PaymentRecordStatus;
  amountMinor: number;
  currency: string;
  customerEmail: string | null;
  metadata: Record<string, string>;
  createdAt: Date;
}

export interface NormalizedRefund {
  providerRefundId: string;
  providerPaymentId: string;
  /** Null when the provider did not report an amount (a full refund then means the whole payment). */
  amountMinor: number | null;
  isPartial: boolean;
  status: 'succeeded' | 'failed' | 'pending' | 'review';
}

export type ProviderEvent =
  | { kind: 'subscription'; id: string; type: string; occurredAt: Date; subscription: NormalizedSubscription }
  | { kind: 'payment'; id: string; type: string; occurredAt: Date; payment: NormalizedPayment }
  | { kind: 'refund'; id: string; type: string; occurredAt: Date; refund: NormalizedRefund }
  /** Verified and understood as a Dodo event, but not one billing acts on. Still recorded. */
  | { kind: 'ignored'; id: string; type: string; occurredAt: Date };

export interface CheckoutRequest {
  providerProductId: string;
  customerEmail: string;
  customerName: string;
  /** Echoed back by the provider on webhooks; used to link a subscription to a workspace. */
  metadata: Record<string, string>;
  returnUrl: string;
}

export interface InvoiceFile {
  contentType: string;
  body: Readable;
}

/** Thrown when a webhook's signature, timestamp or body cannot be trusted. */
export class WebhookVerificationError extends Error {
  constructor(message = 'Invalid webhook signature') {
    super(message);
    this.name = 'WebhookVerificationError';
  }
}

/** The provider rejected or failed a call. `cause` holds the SDK error; never shown to clients. */
export class PaymentProviderError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    cause?: unknown,
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PaymentProviderError';
  }
}

export interface PaymentProvider {
  readonly name: string;

  createCheckout(request: CheckoutRequest): Promise<{ sessionId: string; checkoutUrl: string }>;
  /** Moves an existing subscription to another product. The result arrives later as a webhook. */
  changePlan(providerSubscriptionId: string, providerProductId: string): Promise<void>;
  /** Schedules (or un-schedules) cancellation at the end of the paid period; returns the provider's resulting state. */
  setCancelAtPeriodEnd(providerSubscriptionId: string, cancel: boolean): Promise<NormalizedSubscription>;
  getSubscription(providerSubscriptionId: string): Promise<NormalizedSubscription>;
  createPortalSession(providerCustomerId: string): Promise<{ url: string }>;
  getInvoice(providerPaymentId: string): Promise<InvoiceFile>;

  /** Verifies the signature against the raw body and returns the normalized event. Throws WebhookVerificationError. */
  verifyWebhook(rawBody: string, headers: Record<string, string>): ProviderEvent;
}
