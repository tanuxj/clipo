'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { hasRoleAtLeast, type BillingInterval, type PlanDto, type SubscriptionStatus } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { ConfirmButton } from '@/components/ui/confirm-button';
import { Pager } from '@/components/ui/pager';
import { StatusBadge } from '@/components/ui/status-badge';
import { ApiError } from '@/lib/api-client';
import { formatDate, formatDateTime, formatMoney } from '@/lib/format';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';
import { IntervalToggle, PlanCards, yearlySavingPercent } from './plan-cards';
import { UsageMeters } from './usage-meters';
import {
  invoiceUrl,
  useBillingOverview,
  useCancelSubscription,
  useChangePlan,
  useCheckout,
  usePayments,
  usePlans,
  usePortal,
  useRefreshSubscription,
  useResumeSubscription,
} from './use-billing';

const STATUS_COPY: Partial<Record<SubscriptionStatus, string>> = {
  PAST_DUE: 'Your last payment did not go through. Access continues for now: update your payment method to avoid interruption.',
  ON_HOLD: 'Your payment failed and the subscription is on hold. Update your payment method to restore access.',
  PAUSED: 'This subscription is paused.',
  CANCELLED: 'This subscription has ended. Choose a plan to continue.',
  EXPIRED: 'This subscription has expired. Choose a plan to continue.',
  FAILED: 'The first payment failed, so no subscription was started. Try again with another payment method.',
};

const errorText = (e: unknown) => (e instanceof ApiError ? e.message : e ? 'Something went wrong. Please try again.' : null);

/** After returning from checkout, wait for the provider's confirmation (a webhook). Never assumes success. */
function CheckoutReturnNotice({ entitled, onRefresh, refreshing }: { entitled: boolean; onRefresh: () => void; refreshing: boolean }) {
  const [waitedTooLong, setWaitedTooLong] = useState(false);
  useEffect(() => {
    if (entitled) return;
    const t = setTimeout(() => setWaitedTooLong(true), 90_000);
    return () => clearTimeout(t);
  }, [entitled]);

  if (entitled) {
    return (
      <p role="status" className="rounded-lg border border-success/40 bg-success/10 px-4 py-3 text-sm" data-testid="checkout-confirmed">
        Payment confirmed. Your plan is active.
      </p>
    );
  }
  return (
    <div role="status" className="space-y-2 rounded-lg border border-line bg-surface px-4 py-3 text-sm" data-testid="checkout-waiting">
      <p>
        <span className="font-medium">Waiting for payment confirmation.</span> We activate your plan only after the payment provider confirms it,
        which usually takes a few seconds.
      </p>
      {waitedTooLong && (
        <p className="text-muted-foreground">
          Taking longer than expected. If you completed payment, you can{' '}
          <button className="underline underline-offset-4" onClick={onRefresh} disabled={refreshing}>
            check with the provider now
          </button>
          , or contact support if it still does not appear.
        </p>
      )}
    </div>
  );
}

export function BillingView() {
  const ws = useActiveWorkspace();
  const params = useSearchParams();
  const returning = params.get('checkout') === 'return';
  const [interval, setInterval_] = useState<BillingInterval>('MONTH');
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);

  const overview = useBillingOverview({ pollMs: returning ? 3000 : false });
  const plans = usePlans();
  const checkout = useCheckout();
  const changePlan = useChangePlan();
  const cancel = useCancelSubscription();
  const resume = useResumeSubscription();
  const refresh = useRefreshSubscription();
  const portal = usePortal();

  const canManage = ws ? hasRoleAtLeast(ws.role, 'ADMIN') : false;
  const data = overview.data;
  const sub = data?.subscription ?? null;
  const payments = usePayments(paymentsPage, canManage && Boolean(data), returning ? 3000 : false);

  // Open the interval toggle on the subscriber's own interval, once.
  const didInit = useRef(false);
  useEffect(() => {
    if (!didInit.current && sub) {
      didInit.current = true;
      setInterval_(sub.interval);
    }
  }, [sub]);

  if (overview.isPending || plans.isPending) return <p className="text-sm text-muted-foreground">Loading billing…</p>;
  if (overview.isError || plans.isError || !data || !plans.data) {
    return <p role="alert" className="text-sm text-destructive">Could not load billing information.</p>;
  }

  const hasLiveSubscription = Boolean(sub && ['ACTIVE', 'PAST_DUE', 'ON_HOLD', 'PAUSED'].includes(sub.status));
  const savingPercent = yearlySavingPercent(plans.data);
  const mutationError = errorText(checkout.error ?? changePlan.error ?? cancel.error ?? resume.error ?? portal.error ?? refresh.error);

  const disabledReason = !canManage
    ? 'Only workspace admins can change billing.'
    : !data.configured
      ? 'Billing is not set up on this server yet.'
      : null;

  const onSelect = (plan: PlanDto) => {
    setNotice(null);
    const selection = { planCode: plan.code, interval };
    if (hasLiveSubscription) {
      changePlan.mutate(selection, {
        onSuccess: () =>
          setNotice(`Plan change to ${plan.name} requested. It takes effect once the payment provider confirms it; this page updates automatically.`),
      });
    } else {
      checkout.mutate(selection);
    }
  };

  return (
    <div className="space-y-10">
      <h1 className="display text-4xl">Billing</h1>

      {returning && <CheckoutReturnNotice entitled={data.entitled} onRefresh={() => refresh.mutate(undefined)} refreshing={refresh.isPending} />}
      {!data.configured && (
        <p role="note" className="rounded-lg border border-line bg-surface px-4 py-3 text-sm text-muted-foreground">
          Billing is not set up on this server yet, so plans cannot be purchased. Everything you already have stays available.
        </p>
      )}
      {!canManage && (
        <p role="note" className="text-sm text-muted-foreground">You can see the plan and usage. Only workspace admins can change billing.</p>
      )}
      {notice && <p role="status" className="rounded-lg border border-line bg-surface px-4 py-3 text-sm">{notice}</p>}
      {mutationError && <p role="alert" className="text-sm text-destructive">{mutationError}</p>}

      <section className="space-y-3" aria-label="Current plan">
        <h2 className="label">Your plan</h2>
        {sub ? (
          <div className="space-y-4 rounded-lg border border-line bg-surface p-5" data-testid="current-plan">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <p className="display text-3xl">{sub.planName}</p>
                <StatusBadge status={sub.status} />
              </div>
              <p className="label text-muted-foreground">{sub.interval === 'MONTH' ? 'Billed monthly' : 'Billed yearly'}</p>
            </div>
            {STATUS_COPY[sub.status] && <p className="text-sm text-muted-foreground">{STATUS_COPY[sub.status]}</p>}
            {sub.currentPeriodEnd && ['ACTIVE', 'PAST_DUE'].includes(sub.status) && (
              <p className="text-sm text-muted-foreground" data-testid="period-line">
                {sub.cancelAtPeriodEnd
                  ? `Cancels on ${formatDate(sub.currentPeriodEnd)}. You keep full access until then.`
                  : `Renews on ${formatDate(sub.currentPeriodEnd)}.`}
              </p>
            )}
            {canManage && data.configured && hasLiveSubscription && (
              <div className="flex flex-wrap gap-2 pt-1">
                <Button variant="outline" size="sm" disabled={portal.isPending} onClick={() => portal.mutate(undefined)}>
                  Manage payment method
                </Button>
                {sub.cancelAtPeriodEnd ? (
                  <Button size="sm" disabled={resume.isPending} onClick={() => resume.mutate(undefined)}>
                    Keep my plan
                  </Button>
                ) : (
                  <ConfirmButton size="sm" variant="ghost" confirmLabel="Confirm cancellation" disabled={cancel.isPending} onConfirm={() => cancel.mutate(undefined)}>
                    Cancel plan
                  </ConfirmButton>
                )}
                <Button variant="ghost" size="sm" disabled={refresh.isPending} onClick={() => refresh.mutate(undefined)}>
                  Refresh status
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-line bg-surface p-6" data-testid="no-plan">
            <p className="label">No plan yet</p>
            <p className="mt-2 max-w-prose text-sm text-muted-foreground">
              {data.checkoutPending
                ? 'Your checkout is still open. Once payment is confirmed your plan appears here.'
                : 'Choose a plan to create projects and upload videos. Every plan is paid; there is no free tier.'}
            </p>
          </div>
        )}
      </section>

      <section className="space-y-3" aria-label="Usage">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="label">Usage</h2>
          {data.periodEnd && <p className="text-xs text-muted-foreground">Period ends {formatDate(data.periodEnd)}</p>}
        </div>
        <UsageMeters usage={data.usage} noPlan={!data.plan} />
      </section>

      <section className="space-y-4" aria-label="Plans">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="label">{hasLiveSubscription ? 'Change plan' : 'Choose a plan'}</h2>
          <IntervalToggle value={interval} onChange={setInterval_} savingPercent={savingPercent} />
        </div>
        <PlanCards
          plans={plans.data}
          interval={interval}
          current={sub && hasLiveSubscription ? { code: sub.planCode, interval: sub.interval } : null}
          action={{
            label: (p) => (hasLiveSubscription ? `Switch to ${p.name}` : `Subscribe to ${p.name}`),
            onSelect,
            disabledReason,
            busyCode: checkout.isPending || changePlan.isPending ? ((checkout.variables ?? changePlan.variables)?.planCode ?? null) : null,
          }}
        />
        {disabledReason && <p className="text-xs text-muted-foreground">{disabledReason}</p>}
        <p className="text-xs text-muted-foreground">
          Payments are handled by Dodo Payments on a hosted checkout. Plan changes are prorated and confirmed by the provider.
        </p>
      </section>

      {canManage && (
        <section className="space-y-3" aria-label="Payment history">
          <h2 className="label">Payment history</h2>
          {payments.isPending && <p className="text-sm text-muted-foreground">Loading payments…</p>}
          {payments.data && payments.data.total === 0 && (
            <p className="rounded-lg border border-dashed border-line bg-surface p-5 text-sm text-muted-foreground">No payments yet.</p>
          )}
          {payments.data && payments.data.total > 0 && (
            <>
              <div className="overflow-x-auto rounded-lg border border-line bg-surface">
                <table className="w-full min-w-[520px] text-left text-sm" data-testid="payments-table">
                  <thead>
                    <tr className="border-b border-line">
                      {['Date', 'Amount', 'Status', 'Refunded', ''].map((h) => (
                        <th key={h} className="label px-4 py-3 font-medium text-muted-foreground">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {payments.data.items.map((p) => (
                      <tr key={p.id} className="border-b border-line last:border-b-0">
                        <td className="px-4 py-3">{formatDateTime(p.createdAt)}</td>
                        <td className="px-4 py-3 tabular-nums">{formatMoney(p.amountMinor, p.currency)}</td>
                        <td className="px-4 py-3"><StatusBadge status={p.status} /></td>
                        <td className="px-4 py-3 tabular-nums text-muted-foreground">{p.refundedMinor > 0 ? formatMoney(p.refundedMinor, p.currency) : '–'}</td>
                        <td className="px-4 py-3 text-right">
                          {p.hasInvoice && ws && (
                            <a href={invoiceUrl(ws.id, p.id)} target="_blank" rel="noopener" className="label underline underline-offset-4">
                              Invoice
                            </a>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager page={payments.data.page} pageSize={payments.data.pageSize} total={payments.data.total} onPage={setPaymentsPage} />
            </>
          )}
        </section>
      )}
    </div>
  );
}
