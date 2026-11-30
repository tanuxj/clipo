import type {
  BillingInterval,
  BillingOverviewDto,
  Page,
  PaymentDto,
  PlanCode,
  PlanDto,
  SubscriptionDto,
} from '@clipo/shared-types';
import { AppError, ConflictError, NotFoundError } from '../../common/errors';
import type { Env } from '../../config/env';
import {
  PaymentProviderError,
  type InvoiceFile,
  type PaymentProvider,
} from '../../integrations/payments/payment-provider';
import type { AuditService } from '../audit/audit.service';
import type { UsersRepository } from '../users/users.repository';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import type { BillingRepository } from './billing.repository';
import { LIVE_STATUSES, type PaymentRecord, type PlanRecord, type SubscriptionRecord } from './billing.types';
import type { EntitlementsService } from './entitlements.service';
import type { SubscriptionSyncService } from './subscription-sync.service';
import { USAGE_METRICS, type UsageService } from './usage.service';

const GIB = 1024 ** 3;
const CHECKOUT_PENDING_MINUTES = 120;

export const toPlanDto = (p: PlanRecord): PlanDto => ({
  code: p.code,
  name: p.name,
  description: p.description,
  limits: p.limits,
  prices: p.prices.map((x) => ({
    interval: x.interval,
    amountMinor: x.amountMinor,
    currency: x.currency,
    // Without a configured provider product there is nothing to sell, so the UI must not offer it.
    available: x.providerProductId !== null,
  })),
});

const toSubscriptionDto = (s: SubscriptionRecord): SubscriptionDto => ({
  id: s.id,
  planCode: s.planCode,
  planName: s.planName,
  interval: s.interval,
  status: s.status,
  currentPeriodStart: s.currentPeriodStart?.toISOString() ?? null,
  currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
  cancelAtPeriodEnd: s.cancelAtPeriodEnd,
  createdAt: s.createdAt.toISOString(),
});

const toPaymentDto = (p: PaymentRecord): PaymentDto => ({
  id: p.id,
  status: p.status,
  amountMinor: p.amountMinor,
  refundedMinor: p.refundedMinor,
  currency: p.currency,
  createdAt: p.createdAt.toISOString(),
  hasInvoice: p.status === 'SUCCEEDED',
});

export class BillingService {
  constructor(
    private readonly deps: {
      env: Pick<Env, 'APP_URL'>;
      billing: BillingRepository;
      entitlements: EntitlementsService;
      usage: UsageService;
      sync: SubscriptionSyncService;
      users: UsersRepository;
      audit: AuditService;
      provider: PaymentProvider | null;
    },
  ) {}

  /** Billing actions need the provider; without one the answer is a clear 503, not a crash. */
  private provider(): PaymentProvider {
    if (!this.deps.provider) {
      throw new AppError(503, 'BILLING_NOT_CONFIGURED', 'Billing is not set up on this server yet.');
    }
    return this.deps.provider;
  }

  /** Wraps provider failures: the client gets a safe message; the cause stays in server logs. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PaymentProviderError) {
        throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'The payment provider could not complete that. Please try again.', { cause: err, expose: false });
      }
      throw err;
    }
  }

  async listPlans(): Promise<PlanDto[]> {
    return (await this.deps.billing.listPlans()).map(toPlanDto);
  }

  async overview(ctx: WorkspaceContext): Promise<BillingOverviewDto> {
    const { billing, entitlements, usage } = this.deps;
    const ent = await entitlements.get(ctx.workspaceId);
    const counts = await entitlements.counts(ctx.workspaceId);
    const processing = ent.periodStart
      ? await usage.totals(ctx.workspaceId, USAGE_METRICS.PROCESSING_SECONDS, ent.periodStart)
      : { used: 0, reserved: 0 };
    const limits = ent.plan?.limits;
    const toMinutes = (seconds: number) => Math.round(seconds / 6) / 10; // one decimal

    return {
      configured: this.deps.provider !== null,
      subscription: ent.subscription ? toSubscriptionDto(ent.subscription) : null,
      entitled: ent.entitled,
      plan: ent.plan ? toPlanDto(ent.plan) : null,
      usage: {
        processingMinutes: { used: toMinutes(processing.used), reserved: toMinutes(processing.reserved), limit: limits?.processingMinutes ?? null },
        projects: { used: counts.projects, reserved: 0, limit: limits?.projects ?? null },
        storageBytes: { used: counts.storageBytes, reserved: 0, limit: limits?.storageGb != null ? limits.storageGb * GIB : null },
        teamMembers: { used: counts.teamMembers, reserved: 0, limit: limits?.teamMembers ?? null },
      },
      periodStart: ent.periodStart?.toISOString() ?? null,
      periodEnd: ent.periodEnd?.toISOString() ?? null,
      checkoutPending: !ent.entitled && (await billing.hasRecentCheckout(ctx.workspaceId, CHECKOUT_PENDING_MINUTES)),
    };
  }

  // ---- subscribe ------------------------------------------------------------

  async createCheckout(ctx: WorkspaceContext, input: { planCode: PlanCode; interval: BillingInterval }): Promise<{ checkoutUrl: string }> {
    const provider = this.provider();
    const { billing, users, audit, env } = this.deps;

    const current = await billing.findCurrentSubscription(ctx.workspaceId);
    if (current && LIVE_STATUSES.includes(current.status)) {
      throw new ConflictError('This workspace already has a subscription. Change plan instead of subscribing again.');
    }

    const price = await billing.findPrice(input.planCode, input.interval);
    if (!price) throw new NotFoundError('Plan not found');
    if (!price.providerProductId) {
      throw new AppError(409, 'PLAN_UNAVAILABLE', 'This plan cannot be purchased yet.');
    }

    const user = await users.findById(ctx.userId);
    if (!user) throw new NotFoundError('User not found');

    const session = await this.guard(() =>
      provider.createCheckout({
        providerProductId: price.providerProductId!,
        customerEmail: user.email,
        customerName: user.name,
        // Echoed on webhooks so the resulting subscription can be tied back to this workspace.
        metadata: {
          workspace_id: ctx.workspaceId,
          plan_code: price.planCode,
          interval: price.interval,
          plan_price_id: price.id,
          initiated_by: ctx.userId,
        },
        returnUrl: `${env.APP_URL.replace(/\/$/, '')}/billing?checkout=return`,
      }),
    );

    await billing.createCheckoutSession({
      workspaceId: ctx.workspaceId,
      planPriceId: price.id,
      createdBy: ctx.userId,
      providerSessionId: session.sessionId,
      customerEmail: user.email,
    });
    await audit.record({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      action: 'billing.checkout_created',
      targetType: 'plan',
      targetId: `${price.planCode}:${price.interval}`,
    });
    return { checkoutUrl: session.checkoutUrl };
  }

  // ---- manage ---------------------------------------------------------------

  private async requireLiveSubscription(workspaceId: string): Promise<SubscriptionRecord> {
    const sub = await this.deps.billing.findCurrentSubscription(workspaceId);
    if (!sub || !LIVE_STATUSES.includes(sub.status)) throw new NotFoundError('No active subscription');
    return sub;
  }

  /**
   * Asks the provider to move to another plan. Nothing changes locally until the provider confirms with a
   * webhook, so the UI shows the old plan until then. Moving to a smaller plan is refused while usage exceeds it.
   */
  async changePlan(ctx: WorkspaceContext, input: { planCode: PlanCode; interval: BillingInterval }): Promise<{ status: 'requested' }> {
    const provider = this.provider();
    const { billing, entitlements, audit } = this.deps;
    const sub = await this.requireLiveSubscription(ctx.workspaceId);
    if (sub.status !== 'ACTIVE') throw new ConflictError('Plan changes need an active subscription. Resolve the payment issue first.');
    if (sub.planCode === input.planCode && sub.interval === input.interval) throw new AppError(409, 'NO_CHANGE', 'You are already on this plan.');

    const price = await billing.findPrice(input.planCode, input.interval);
    if (!price) throw new NotFoundError('Plan not found');
    if (!price.providerProductId) throw new AppError(409, 'PLAN_UNAVAILABLE', 'This plan cannot be selected yet.');

    const target = await billing.findPlanById(price.planId);
    const blockers = target ? await entitlements.downgradeBlockers(ctx.workspaceId, target) : [];
    if (blockers.length) {
      throw new AppError(409, 'PLAN_LIMIT_EXCEEDED', `You cannot switch to ${price.planName} yet. ${blockers.join(' ')}`, { details: { reasons: blockers } });
    }

    await this.guard(() => provider.changePlan(sub.providerSubscriptionId, price.providerProductId!));
    await audit.record({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      action: 'billing.plan_change_requested',
      targetType: 'subscription',
      targetId: sub.id,
      metadata: { from: `${sub.planCode}:${sub.interval}`, to: `${price.planCode}:${price.interval}` },
    });
    return { status: 'requested' };
  }

  /** Cancel at the end of the paid period (access continues until then) or take that back. */
  async setCancellation(ctx: WorkspaceContext, cancel: boolean): Promise<SubscriptionDto> {
    const provider = this.provider();
    const sub = await this.requireLiveSubscription(ctx.workspaceId);
    // The provider's response is its confirmed state, so it is safe to store immediately.
    const snapshot = await this.guard(() => provider.setCancelAtPeriodEnd(sub.providerSubscriptionId, cancel));
    await this.deps.sync.apply(snapshot, new Date());
    await this.deps.audit.record({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      action: cancel ? 'billing.cancellation_scheduled' : 'billing.cancellation_withdrawn',
      targetType: 'subscription',
      targetId: sub.id,
    });
    const updated = await this.requireCurrent(ctx.workspaceId);
    return toSubscriptionDto(updated);
  }

  async createPortalSession(ctx: WorkspaceContext): Promise<{ url: string }> {
    const provider = this.provider();
    const sub = await this.deps.billing.findCurrentSubscription(ctx.workspaceId);
    if (!sub?.providerCustomerId) throw new NotFoundError('No billing account yet');
    const session = await this.guard(() => provider.createPortalSession(sub.providerCustomerId!));
    await this.deps.audit.record({ workspaceId: ctx.workspaceId, actorId: ctx.userId, action: 'billing.portal_opened', targetType: 'subscription', targetId: sub.id });
    return session;
  }

  /** Reads the subscription straight from the provider (useful if a webhook is delayed). Never invents state. */
  async refresh(ctx: WorkspaceContext): Promise<SubscriptionDto> {
    const provider = this.provider();
    const sub = await this.deps.billing.findCurrentSubscription(ctx.workspaceId);
    if (!sub) throw new NotFoundError('No subscription to refresh yet');
    const snapshot = await this.guard(() => provider.getSubscription(sub.providerSubscriptionId));
    await this.deps.sync.apply(snapshot, new Date());
    return toSubscriptionDto(await this.requireCurrent(ctx.workspaceId));
  }

  private async requireCurrent(workspaceId: string): Promise<SubscriptionRecord> {
    const sub = await this.deps.billing.findCurrentSubscription(workspaceId);
    if (!sub) throw new NotFoundError('Subscription not found');
    return sub;
  }

  // ---- payments -------------------------------------------------------------

  async listPayments(ctx: WorkspaceContext, page: number, pageSize: number): Promise<Page<PaymentDto>> {
    const result = await this.deps.billing.listPayments(ctx.workspaceId, page, pageSize);
    return { ...result, items: result.items.map(toPaymentDto) };
  }

  async invoice(ctx: WorkspaceContext, paymentId: string): Promise<InvoiceFile> {
    const provider = this.provider();
    const payment = await this.deps.billing.findPaymentForWorkspace(ctx.workspaceId, paymentId);
    if (!payment) throw new NotFoundError('Payment not found');
    if (payment.status !== 'SUCCEEDED') throw new AppError(409, 'NO_INVOICE', 'There is no invoice for a payment that did not succeed.');
    return this.guard(() => provider.getInvoice(payment.providerPaymentId));
  }
}
