import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { Webhook } from 'standardwebhooks';
import { TEST_WEBHOOK_SECRET } from './setup-env';

/**
 * Webhook fixtures. Event names and field names follow the official Dodo SDK types (the mapper that reads
 * them is compiled against those types); only fields Clipo reads are populated.
 */
type Status = 'pending' | 'active' | 'past_due' | 'on_hold' | 'paused' | 'cancelled' | 'failed' | 'expired';

export interface SubscriptionFixture {
  subscriptionId: string;
  productId: string;
  status?: Status;
  workspaceId?: string;
  email?: string;
  customerId?: string;
  cancelAtPeriodEnd?: boolean;
  periodStart?: Date;
  periodEnd?: Date;
  metadata?: Record<string, string>;
}

const iso = (d: Date) => d.toISOString();

export function subscriptionEvent(type: string, f: SubscriptionFixture, at: Date = new Date()) {
  const start = f.periodStart ?? new Date(at.getTime() - 86_400_000);
  const end = f.periodEnd ?? new Date(at.getTime() + 29 * 86_400_000);
  return {
    business_id: 'bus_test',
    type,
    timestamp: iso(at),
    data: {
      subscription_id: f.subscriptionId,
      product_id: f.productId,
      status: f.status ?? 'active',
      customer: {
        customer_id: f.customerId ?? `cus_${f.subscriptionId}`,
        email: f.email ?? 'owner@example.test',
        name: 'Test Owner',
      },
      previous_billing_date: iso(start),
      next_billing_date: iso(end),
      cancel_at_next_billing_date: f.cancelAtPeriodEnd ?? false,
      cancelled_at: null,
      created_at: iso(start),
      currency: 'USD',
      quantity: 1,
      recurring_pre_tax_amount: 4900,
      billing: { country: 'US', city: 'Springfield', street: '1 Private Street', zipcode: '12345', state: 'IL' },
      metadata: f.metadata ?? (f.workspaceId ? { workspace_id: f.workspaceId } : {}),
    },
  };
}

export function paymentEvent(
  type: 'payment.succeeded' | 'payment.failed' | 'payment.processing' | 'payment.cancelled',
  f: { paymentId: string; subscriptionId?: string | null; amountMinor?: number; workspaceId?: string; email?: string },
  at: Date = new Date(),
) {
  return {
    business_id: 'bus_test',
    type,
    timestamp: iso(at),
    data: {
      payment_id: f.paymentId,
      subscription_ids: f.subscriptionId ? [f.subscriptionId] : [],
      total_amount: f.amountMinor ?? 4900,
      currency: 'USD',
      customer: { customer_id: 'cus_x', email: f.email ?? 'owner@example.test', name: 'Test Owner' },
      metadata: f.workspaceId ? { workspace_id: f.workspaceId } : {},
      created_at: iso(at),
      refunds: [],
    },
  };
}

export function refundEvent(
  type: 'refund.succeeded' | 'refund.failed',
  f: { refundId: string; paymentId: string; amountMinor: number | null; isPartial?: boolean },
  at: Date = new Date(),
) {
  return {
    business_id: 'bus_test',
    type,
    timestamp: iso(at),
    data: {
      refund_id: f.refundId,
      payment_id: f.paymentId,
      amount: f.amountMinor,
      is_partial: f.isPartial ?? true,
      status: type === 'refund.succeeded' ? 'succeeded' : 'failed',
      created_at: iso(at),
      metadata: {},
    },
  };
}

export const newSubscriptionId = () => `sub_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
export const newPaymentId = () => `pay_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

/** Sends an event the way Dodo does: raw JSON body plus Standard Webhooks signature headers. */
export function deliver(
  app: Express,
  event: object,
  options: { id?: string; signedAt?: Date; secret?: string; tamper?: boolean; omitHeaders?: boolean } = {},
) {
  const body = JSON.stringify(event);
  const id = options.id ?? `msg_${randomUUID()}`;
  const signedAt = options.signedAt ?? new Date();
  const signature = new Webhook(options.secret ?? TEST_WEBHOOK_SECRET).sign(id, signedAt, body);

  const req = request(app).post('/api/v1/webhooks/dodo').set('Content-Type', 'application/json');
  if (!options.omitHeaders) {
    req.set({
      'webhook-id': id,
      'webhook-timestamp': String(Math.floor(signedAt.getTime() / 1000)),
      'webhook-signature': signature,
    });
  }
  // `tamper` changes the body after signing, as an attacker rewriting a captured request would.
  return req.send(options.tamper ? body.replace('"active"', '"expired"') : body);
}
