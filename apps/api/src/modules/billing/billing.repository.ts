import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { BillingInterval, ExportQuality, Page, PaymentRecordStatus, PlanCode, SubscriptionStatus } from '@clipo/shared-types';
import { offsetOf } from '../../common/utils/pagination';
import type { NormalizedPayment, NormalizedSubscription } from '../../integrations/payments/payment-provider';
import {
  LIVE_STATUSES,
  NonRetryableWebhookError,
  type PaymentRecord,
  type PlanPriceRecord,
  type PlanRecord,
  type SubscriptionRecord,
} from './billing.types';

interface PlanRow {
  id: string;
  code: PlanCode;
  name: string;
  description: string;
  processing_minutes: number | null;
  projects_limit: number | null;
  export_quality: ExportQuality;
  brand_kits_limit: number | null;
  team_members_limit: number | null;
  storage_gb: number | null;
}

interface PriceRow {
  id: string;
  plan_id: string;
  plan_code: PlanCode;
  plan_name: string;
  interval: BillingInterval;
  amount_minor: number;
  currency: string;
  provider_product_id: string | null;
}

interface SubscriptionRow {
  id: string;
  workspace_id: string;
  plan_id: string;
  plan_code: PlanCode;
  plan_name: string;
  interval: BillingInterval;
  status: SubscriptionStatus;
  provider_subscription_id: string;
  provider_customer_id: string | null;
  customer_email: string | null;
  current_period_start: Date | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  cancelled_at: Date | null;
  last_event_at: Date;
  created_at: Date;
}

interface PaymentRow {
  id: string;
  workspace_id: string;
  provider_payment_id: string;
  status: PaymentRecordStatus;
  amount_minor: string;
  refunded_minor: string;
  currency: string;
  created_at: Date;
}

const toPrice = (r: PriceRow): PlanPriceRecord => ({
  id: r.id,
  planId: r.plan_id,
  planCode: r.plan_code,
  planName: r.plan_name,
  interval: r.interval,
  amountMinor: r.amount_minor,
  currency: r.currency,
  providerProductId: r.provider_product_id,
});

const toSubscription = (r: SubscriptionRow): SubscriptionRecord => ({
  id: r.id,
  workspaceId: r.workspace_id,
  planId: r.plan_id,
  planCode: r.plan_code,
  planName: r.plan_name,
  interval: r.interval,
  status: r.status,
  providerSubscriptionId: r.provider_subscription_id,
  providerCustomerId: r.provider_customer_id,
  customerEmail: r.customer_email,
  currentPeriodStart: r.current_period_start,
  currentPeriodEnd: r.current_period_end,
  cancelAtPeriodEnd: r.cancel_at_period_end,
  cancelledAt: r.cancelled_at,
  lastEventAt: r.last_event_at,
  createdAt: r.created_at,
});

const toPayment = (r: PaymentRow): PaymentRecord => ({
  id: r.id,
  workspaceId: r.workspace_id,
  providerPaymentId: r.provider_payment_id,
  status: r.status,
  amountMinor: Number(r.amount_minor),
  refundedMinor: Number(r.refunded_minor),
  currency: r.currency,
  createdAt: r.created_at,
});

const SUBSCRIPTION_SELECT = `
  SELECT s.id, s.workspace_id, s.plan_id, p.code AS plan_code, p.name AS plan_name, s.interval, s.status,
         s.provider_subscription_id, s.provider_customer_id, s.customer_email, s.current_period_start,
         s.current_period_end, s.cancel_at_period_end, s.cancelled_at, s.last_event_at, s.created_at
    FROM subscriptions s JOIN plans p ON p.id = s.plan_id`;

const PRICE_SELECT = `
  SELECT pp.id, pp.plan_id, p.code AS plan_code, p.name AS plan_name, pp.interval, pp.amount_minor, pp.currency,
         pp.provider_product_id
    FROM plan_prices pp JOIN plans p ON p.id = pp.plan_id`;

const isUniqueViolation = (err: unknown, constraint: string): boolean => {
  const e = err as { name?: string; parent?: { constraint?: string }; original?: { constraint?: string } };
  return e?.name === 'SequelizeUniqueConstraintError' && (e.parent?.constraint ?? e.original?.constraint) === constraint;
};

/** All SQL for plans, subscriptions, payments, webhook deliveries and checkout sessions. */
export class BillingRepository {
  constructor(private readonly sequelize: Sequelize) {}

  private select<T extends object>(sql: string, replacements: Record<string, unknown> = {}, transaction?: Transaction) {
    return this.sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction });
  }

  // ---- plans ---------------------------------------------------------------

  /** Active plans are what can be bought; retired plans stay readable for the subscribers still on them. */
  async listPlans(options: { includeInactive?: boolean } = {}): Promise<PlanRecord[]> {
    const only = options.includeInactive ? '' : 'WHERE active = true';
    const plans = await this.select<PlanRow>(`SELECT * FROM plans ${only} ORDER BY sort_order`);
    const prices = await this.select<PriceRow>(`${PRICE_SELECT} ${options.includeInactive ? '' : 'WHERE p.active = true'} ORDER BY pp.interval`);
    return plans.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      description: p.description,
      limits: {
        processingMinutes: p.processing_minutes,
        projects: p.projects_limit,
        exportQuality: p.export_quality,
        brandKits: p.brand_kits_limit,
        teamMembers: p.team_members_limit,
        storageGb: p.storage_gb,
      },
      prices: prices.filter((x) => x.plan_id === p.id).map(toPrice),
    }));
  }

  async findPlanById(planId: string): Promise<PlanRecord | null> {
    return (await this.listPlans({ includeInactive: true })).find((p) => p.id === planId) ?? null;
  }

  async findPrice(planCode: PlanCode, interval: BillingInterval): Promise<PlanPriceRecord | null> {
    const [row] = await this.select<PriceRow>(`${PRICE_SELECT} WHERE p.code = :planCode AND pp.interval = :interval AND p.active = true`, {
      planCode,
      interval,
    });
    return row ? toPrice(row) : null;
  }

  async findPriceByProduct(providerProductId: string, transaction?: Transaction): Promise<PlanPriceRecord | null> {
    const [row] = await this.select<PriceRow>(`${PRICE_SELECT} WHERE pp.provider_product_id = :providerProductId`, { providerProductId }, transaction);
    return row ? toPrice(row) : null;
  }

  /** Writes provider product ids from configuration into plan_prices. Missing entries are left untouched. */
  async syncProductIds(entries: { planCode: PlanCode; interval: BillingInterval; productId: string }[]): Promise<number> {
    let changed = 0;
    for (const e of entries) {
      const rows = await this.select<{ id: string }>(
        `UPDATE plan_prices pp SET provider_product_id = :productId, updated_at = now()
           FROM plans p
          WHERE p.id = pp.plan_id AND p.code = :planCode AND pp.interval = :interval
            AND pp.provider_product_id IS DISTINCT FROM :productId
        RETURNING pp.id`,
        e,
      );
      changed += rows.length;
    }
    return changed;
  }

  // ---- subscriptions -------------------------------------------------------

  async findSubscriptionByProviderId(providerSubscriptionId: string, transaction?: Transaction): Promise<SubscriptionRecord | null> {
    const [row] = await this.select<SubscriptionRow>(`${SUBSCRIPTION_SELECT} WHERE s.provider_subscription_id = :providerSubscriptionId`, { providerSubscriptionId }, transaction);
    return row ? toSubscription(row) : null;
  }

  /** The subscription that defines the workspace's current state: a live one if any, else the newest. */
  async findCurrentSubscription(workspaceId: string, transaction?: Transaction): Promise<SubscriptionRecord | null> {
    const [row] = await this.select<SubscriptionRow>(
      `${SUBSCRIPTION_SELECT} WHERE s.workspace_id = :workspaceId
        ORDER BY (s.status IN (:live)) DESC, s.created_at DESC LIMIT 1`,
      { workspaceId, live: LIVE_STATUSES },
      transaction,
    );
    return row ? toSubscription(row) : null;
  }

  /**
   * Inserts or updates a subscription from a provider snapshot. An update is applied only if its event time is
   * not older than what is already stored, so redelivered or out-of-order events cannot roll state back.
   * Returns null when the snapshot was stale and nothing changed.
   */
  async saveSubscription(
    input: { workspaceId: string; planId: string; interval: BillingInterval; snapshot: NormalizedSubscription; eventAt: Date },
    transaction: Transaction,
  ): Promise<{ id: string } | null> {
    const s = input.snapshot;
    try {
      const rows = await this.select<{ id: string }>(
        `INSERT INTO subscriptions
           (id, workspace_id, plan_id, interval, status, provider, provider_subscription_id, provider_customer_id,
            customer_email, current_period_start, current_period_end, cancel_at_period_end, cancelled_at,
            last_event_at, created_at, updated_at)
         VALUES (gen_random_uuid(), :workspaceId, :planId, :interval, :status, 'dodo', :providerSubscriptionId,
                 :providerCustomerId, :customerEmail, :periodStart, :periodEnd, :cancelAtPeriodEnd, :cancelledAt,
                 :eventAt, now(), now())
         ON CONFLICT (provider_subscription_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           interval = EXCLUDED.interval,
           status = EXCLUDED.status,
           provider_customer_id = COALESCE(EXCLUDED.provider_customer_id, subscriptions.provider_customer_id),
           customer_email = COALESCE(EXCLUDED.customer_email, subscriptions.customer_email),
           current_period_start = EXCLUDED.current_period_start,
           current_period_end = EXCLUDED.current_period_end,
           cancel_at_period_end = EXCLUDED.cancel_at_period_end,
           cancelled_at = EXCLUDED.cancelled_at,
           last_event_at = EXCLUDED.last_event_at,
           updated_at = now()
         WHERE subscriptions.last_event_at <= EXCLUDED.last_event_at
           AND subscriptions.workspace_id = EXCLUDED.workspace_id
         RETURNING id`,
        {
          workspaceId: input.workspaceId,
          planId: input.planId,
          interval: input.interval,
          status: s.status,
          providerSubscriptionId: s.providerSubscriptionId,
          providerCustomerId: s.providerCustomerId,
          customerEmail: s.customerEmail,
          periodStart: s.currentPeriodStart,
          periodEnd: s.currentPeriodEnd,
          cancelAtPeriodEnd: s.cancelAtPeriodEnd,
          cancelledAt: s.cancelledAt,
          eventAt: input.eventAt,
        },
        transaction,
      );
      return rows[0] ?? null;
    } catch (err) {
      if (isUniqueViolation(err, 'subscriptions_one_live_per_workspace_uq')) {
        throw new NonRetryableWebhookError(
          `Workspace ${input.workspaceId} already has a live subscription; ${s.providerSubscriptionId} needs manual review (likely a duplicate purchase to refund).`,
        );
      }
      throw err;
    }
  }

  // ---- payments ------------------------------------------------------------

  async findPaymentWorkspace(providerPaymentId: string, transaction?: Transaction): Promise<{ id: string; workspaceId: string; amountMinor: number } | null> {
    const [row] = await this.select<{ id: string; workspace_id: string; amount_minor: string }>(
      `SELECT id, workspace_id, amount_minor FROM payments WHERE provider_payment_id = :providerPaymentId`,
      { providerPaymentId },
      transaction,
    );
    return row ? { id: row.id, workspaceId: row.workspace_id, amountMinor: Number(row.amount_minor) } : null;
  }

  /** Same stale-event guard as subscriptions. `paid_at` is set the first time a payment succeeds. */
  async savePayment(
    input: { workspaceId: string; payment: NormalizedPayment; eventAt: Date },
    transaction: Transaction,
  ): Promise<{ id: string } | null> {
    const p = input.payment;
    const rows = await this.select<{ id: string }>(
      `INSERT INTO payments
         (id, workspace_id, subscription_id, provider, provider_payment_id, status, amount_minor, currency, paid_at,
          last_event_at, created_at, updated_at)
       VALUES (gen_random_uuid(), :workspaceId,
               (SELECT id FROM subscriptions WHERE provider_subscription_id = :providerSubscriptionId AND workspace_id = :workspaceId),
               'dodo', :providerPaymentId, :status, :amountMinor, :currency,
               CASE WHEN :status = 'SUCCEEDED' THEN :eventAt::timestamptz END, :eventAt, :createdAt, now())
       ON CONFLICT (provider_payment_id) DO UPDATE SET
         status = EXCLUDED.status,
         amount_minor = EXCLUDED.amount_minor,
         currency = EXCLUDED.currency,
         subscription_id = COALESCE(EXCLUDED.subscription_id, payments.subscription_id),
         paid_at = COALESCE(payments.paid_at, EXCLUDED.paid_at),
         last_event_at = EXCLUDED.last_event_at,
         updated_at = now()
       WHERE payments.last_event_at <= EXCLUDED.last_event_at AND payments.workspace_id = EXCLUDED.workspace_id
       RETURNING id`,
      {
        workspaceId: input.workspaceId,
        providerSubscriptionId: p.providerSubscriptionId,
        providerPaymentId: p.providerPaymentId,
        status: p.status,
        amountMinor: p.amountMinor,
        currency: p.currency.toUpperCase().slice(0, 3),
        eventAt: input.eventAt,
        createdAt: p.createdAt,
      },
      transaction,
    );
    return rows[0] ?? null;
  }

  /** Records a refund keyed by its id, so applying the same refund twice changes nothing. */
  async applyRefund(providerPaymentId: string, providerRefundId: string, amountMinor: number, transaction: Transaction): Promise<boolean> {
    const rows = await this.select<{ id: string }>(
      `UPDATE payments
          SET refunds = refunds || jsonb_build_object(:refundId::text, :amount::bigint),
              refunded_minor = (SELECT COALESCE(SUM(v::bigint), 0)
                                  FROM jsonb_each_text(refunds || jsonb_build_object(:refundId::text, :amount::bigint)) AS t(k, v)),
              updated_at = now()
        WHERE provider_payment_id = :providerPaymentId
        RETURNING id`,
      { providerPaymentId, refundId: providerRefundId, amount: amountMinor },
      transaction,
    );
    return rows.length > 0;
  }

  async listPayments(workspaceId: string, page: number, pageSize: number): Promise<Page<PaymentRecord>> {
    const rows = await this.select<PaymentRow>(
      `SELECT id, workspace_id, provider_payment_id, status, amount_minor, refunded_minor, currency, created_at
         FROM payments WHERE workspace_id = :workspaceId
        ORDER BY created_at DESC, id LIMIT :limit OFFSET :offset`,
      { workspaceId, limit: pageSize, offset: offsetOf(page, pageSize) },
    );
    const [counted] = await this.select<{ total: number }>(`SELECT count(*)::int AS total FROM payments WHERE workspace_id = :workspaceId`, { workspaceId });
    return { items: rows.map(toPayment), page, pageSize, total: counted?.total ?? 0 };
  }

  async findPaymentForWorkspace(workspaceId: string, paymentId: string): Promise<PaymentRecord | null> {
    const [row] = await this.select<PaymentRow>(
      `SELECT id, workspace_id, provider_payment_id, status, amount_minor, refunded_minor, currency, created_at
         FROM payments WHERE workspace_id = :workspaceId AND id = :paymentId`,
      { workspaceId, paymentId },
    );
    return row ? toPayment(row) : null;
  }

  // ---- webhook deliveries --------------------------------------------------

  /** Stores a verified delivery once. `isNew` is false for a redelivery of an id we already hold. */
  async recordWebhook(
    input: { provider: string; providerEventId: string; type: string; payload: unknown; occurredAt: Date },
  ): Promise<{ id: string; status: string; isNew: boolean }> {
    const inserted = await this.select<{ id: string; status: string }>(
      `INSERT INTO webhook_events (id, provider, provider_event_id, type, payload, occurred_at, received_at)
       VALUES (gen_random_uuid(), :provider, :providerEventId, :type, :payload::jsonb, :occurredAt, now())
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING id, status`,
      { ...input, payload: JSON.stringify(input.payload) },
    );
    if (inserted[0]) return { ...inserted[0], isNew: true };
    const [existing] = await this.select<{ id: string; status: string }>(
      `SELECT id, status FROM webhook_events WHERE provider = :provider AND provider_event_id = :providerEventId`,
      input,
    );
    return { id: existing!.id, status: existing!.status, isNew: false };
  }

  async markWebhook(id: string, status: 'PROCESSED' | 'IGNORED' | 'FAILED', error?: string): Promise<void> {
    await this.sequelize.query(
      `UPDATE webhook_events SET status = :status, error = :error, attempts = attempts + 1, processed_at = now() WHERE id = :id`,
      { replacements: { id, status, error: error ? error.slice(0, 2000) : null } },
    );
  }

  // ---- checkout sessions ---------------------------------------------------

  async createCheckoutSession(input: {
    workspaceId: string;
    planPriceId: string;
    createdBy: string;
    providerSessionId: string;
    customerEmail: string;
  }): Promise<void> {
    await this.sequelize.query(
      `INSERT INTO checkout_sessions (id, workspace_id, plan_price_id, created_by, provider_session_id, customer_email, created_at, updated_at)
       VALUES (gen_random_uuid(), :workspaceId, :planPriceId, :createdBy, :providerSessionId, :customerEmail, now(), now())`,
      { replacements: input },
    );
  }

  async hasRecentCheckout(workspaceId: string, withinMinutes: number): Promise<boolean> {
    const [row] = await this.select<{ n: number }>(
      `SELECT count(*)::int AS n FROM checkout_sessions
        WHERE workspace_id = :workspaceId AND status = 'CREATED' AND created_at > now() - (:minutes || ' minutes')::interval`,
      { workspaceId, minutes: String(withinMinutes) },
    );
    return (row?.n ?? 0) > 0;
  }

  /**
   * Fallback for a subscription event that carries no workspace metadata: the recent, still-open checkouts for
   * this customer email and product. Callers act only when exactly one workspace matches.
   */
  async findOpenCheckoutWorkspaces(customerEmail: string, providerProductId: string, withinHours: number, transaction?: Transaction): Promise<string[]> {
    const rows = await this.select<{ workspace_id: string }>(
      `SELECT DISTINCT cs.workspace_id
         FROM checkout_sessions cs JOIN plan_prices pp ON pp.id = cs.plan_price_id
        WHERE lower(cs.customer_email) = lower(:customerEmail) AND pp.provider_product_id = :providerProductId
          AND cs.status = 'CREATED' AND cs.created_at > now() - (:hours || ' hours')::interval`,
      { customerEmail, providerProductId, hours: String(withinHours) },
      transaction,
    );
    return rows.map((r) => r.workspace_id);
  }

  async completeCheckouts(workspaceId: string, transaction: Transaction): Promise<void> {
    await this.sequelize.query(
      `UPDATE checkout_sessions SET status = 'COMPLETED', updated_at = now() WHERE workspace_id = :workspaceId AND status = 'CREATED'`,
      { replacements: { workspaceId }, transaction },
    );
  }

  async workspaceExists(workspaceId: string, transaction?: Transaction): Promise<boolean> {
    const rows = await this.select<{ id: string }>(`SELECT id FROM workspaces WHERE id = :workspaceId`, { workspaceId }, transaction);
    return rows.length > 0;
  }
}
