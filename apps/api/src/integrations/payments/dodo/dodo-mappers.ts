import type DodoPayments from 'dodopayments';
import type { PaymentRecordStatus, SubscriptionStatus } from '@clipo/shared-types';
import type {
  NormalizedPayment,
  NormalizedRefund,
  NormalizedSubscription,
  ProviderEvent,
} from '../payment-provider';

/** Shapes come straight from the official SDK types, so a field rename upstream becomes a compile error here. */
export type DodoWebhookEvent = ReturnType<DodoPayments['webhooks']['unwrap']>;
export type DodoSubscription = Awaited<ReturnType<DodoPayments['subscriptions']['retrieve']>>;
type DodoPayment = Extract<DodoWebhookEvent, { type: 'payment.succeeded' }>['data'];
type DodoRefund = Extract<DodoWebhookEvent, { type: 'refund.succeeded' }>['data'];

const SUBSCRIPTION_STATUS: Record<DodoSubscription['status'], SubscriptionStatus> = {
  pending: 'PENDING',
  active: 'ACTIVE',
  past_due: 'PAST_DUE',
  on_hold: 'ON_HOLD',
  paused: 'PAUSED',
  cancelled: 'CANCELLED',
  failed: 'FAILED',
  expired: 'EXPIRED',
};

const toMetadata = (m: Record<string, string | number | boolean> | null | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k, String(v)]));

const toDate = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

export function mapSubscription(s: DodoSubscription): NormalizedSubscription {
  return {
    providerSubscriptionId: s.subscription_id,
    providerCustomerId: s.customer?.customer_id ?? null,
    customerEmail: s.customer?.email ?? null,
    providerProductId: s.product_id,
    status: SUBSCRIPTION_STATUS[s.status],
    // previous_billing_date opens the current period; next_billing_date closes it.
    currentPeriodStart: toDate(s.previous_billing_date),
    currentPeriodEnd: toDate(s.next_billing_date),
    cancelAtPeriodEnd: s.cancel_at_next_billing_date,
    cancelledAt: toDate(s.cancelled_at),
    metadata: toMetadata(s.metadata),
  };
}

/** The event type is authoritative for a payment's outcome; the optional `status` field is not relied on. */
const PAYMENT_STATUS_BY_EVENT: Record<string, PaymentRecordStatus> = {
  'payment.succeeded': 'SUCCEEDED',
  'payment.failed': 'FAILED',
  'payment.cancelled': 'CANCELLED',
  'payment.processing': 'PROCESSING',
};

export function mapPayment(type: string, p: DodoPayment): NormalizedPayment {
  return {
    providerPaymentId: p.payment_id,
    providerSubscriptionId: p.subscription_ids?.[0] ?? null,
    status: PAYMENT_STATUS_BY_EVENT[type] ?? 'PENDING',
    amountMinor: p.total_amount,
    currency: String(p.currency),
    customerEmail: p.customer?.email ?? null,
    metadata: toMetadata(p.metadata),
    createdAt: toDate(p.created_at) ?? new Date(),
  };
}

export function mapRefund(r: DodoRefund): NormalizedRefund {
  return {
    providerRefundId: r.refund_id,
    providerPaymentId: r.payment_id,
    amountMinor: r.amount ?? null,
    isPartial: r.is_partial,
    status: r.status,
  };
}

/** Maps a verified Dodo event to the provider-neutral form. Unknown or irrelevant event types are carried as `ignored`. */
export function mapEvent(id: string, event: DodoWebhookEvent): ProviderEvent {
  const occurredAt = toDate(event.timestamp) ?? new Date();
  switch (event.type) {
    case 'subscription.active':
    case 'subscription.cancelled':
    case 'subscription.expired':
    case 'subscription.failed':
    case 'subscription.on_hold':
    case 'subscription.past_due':
    case 'subscription.paused':
    case 'subscription.plan_changed':
    case 'subscription.renewed':
    case 'subscription.unpaused':
    case 'subscription.updated':
      return { kind: 'subscription', id, type: event.type, occurredAt, subscription: mapSubscription(event.data) };
    case 'payment.succeeded':
    case 'payment.failed':
    case 'payment.cancelled':
    case 'payment.processing':
      return { kind: 'payment', id, type: event.type, occurredAt, payment: mapPayment(event.type, event.data) };
    case 'refund.succeeded':
    case 'refund.failed':
      return { kind: 'refund', id, type: event.type, occurredAt, refund: mapRefund(event.data) };
    default:
      return { kind: 'ignored', id, type: String((event as { type?: unknown }).type ?? 'unknown'), occurredAt };
  }
}
