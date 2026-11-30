'use client';

import type { BillingInterval, PlanCode, PlanDto, PlanLimitsDto } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';

export function limitLines(l: PlanLimitsDto): string[] {
  return [
    l.processingMinutes === null ? 'Unlimited processing' : `${l.processingMinutes.toLocaleString()} processing minutes / month`,
    l.projects === null ? 'Unlimited projects' : `${l.projects} projects`,
    `${l.exportQuality === '4k' ? '4K' : l.exportQuality} export`,
    l.brandKits === null ? 'Unlimited brand kits' : `${l.brandKits} brand kit${l.brandKits === 1 ? '' : 's'}`,
    l.teamMembers === null ? 'Unlimited team members' : `${l.teamMembers} team member${l.teamMembers === 1 ? '' : 's'}`,
    l.storageGb === null ? 'Unlimited storage' : `${l.storageGb} GB storage`,
  ];
}

/** How much yearly saves versus twelve months, from the real prices. Null if there is no saving. */
export function yearlySavingPercent(plans: PlanDto[]): number | null {
  const savings = plans
    .map((p) => {
      const month = p.prices.find((x) => x.interval === 'MONTH');
      const year = p.prices.find((x) => x.interval === 'YEAR');
      return month && year ? 1 - year.amountMinor / (month.amountMinor * 12) : 0;
    })
    .filter((s) => s > 0.005);
  return savings.length ? Math.round(Math.min(...savings) * 100) : null;
}

export function IntervalToggle({
  value,
  onChange,
  savingPercent,
}: {
  value: BillingInterval;
  onChange: (v: BillingInterval) => void;
  savingPercent: number | null;
}) {
  const options: { id: BillingInterval; label: string }[] = [
    { id: 'MONTH', label: 'Monthly' },
    { id: 'YEAR', label: savingPercent ? `Yearly · save ${savingPercent}%` : 'Yearly' },
  ];
  return (
    <div role="radiogroup" aria-label="Billing interval" className="inline-flex rounded-full border border-line bg-surface p-1">
      {options.map((o) => (
        <button
          key={o.id}
          role="radio"
          aria-checked={value === o.id}
          onClick={() => onChange(o.id)}
          className={cn('label rounded-full px-4 py-2 transition-colors', value === o.id ? 'bg-ink text-ink-foreground' : 'hover:bg-muted')}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

interface PlanCardsProps {
  plans: PlanDto[];
  interval: BillingInterval;
  /** The plan the workspace is on, if any. */
  current?: { code: PlanCode; interval: BillingInterval } | null;
  /** What the action button does and whether the viewer may press it. */
  action: { label: (plan: PlanDto) => string; onSelect: (plan: PlanDto) => void; disabledReason?: string | null; busyCode?: PlanCode | null } | null;
}

export function PlanCards({ plans, interval, current, action }: PlanCardsProps) {
  return (
    <div className="grid gap-4 md:grid-cols-3" data-testid="plan-cards">
      {plans.map((plan) => {
        const price = plan.prices.find((p) => p.interval === interval);
        const isCurrent = current?.code === plan.code && current.interval === interval;
        const isCurrentPlanOtherInterval = current?.code === plan.code && current.interval !== interval;
        const unavailable = !price || !price.available;
        const popular = plan.code === 'pro';
        return (
          <article
            key={plan.code}
            data-testid={`plan-${plan.code}`}
            className={cn('flex flex-col rounded-xl border bg-surface p-6', popular ? 'border-ink' : 'border-line', isCurrent && 'ring-2 ring-primary')}
          >
            <div className="flex items-start justify-between gap-2">
              <h3 className="display text-2xl">{plan.name}</h3>
              {isCurrent && <span className="label rounded-full bg-primary px-2.5 py-1 text-primary-foreground">Current</span>}
              {!isCurrent && popular && <span className="label rounded-full bg-accent px-2.5 py-1 text-accent-foreground">Popular</span>}
            </div>
            <p className="mt-2 min-h-[2.5rem] text-sm text-muted-foreground">{plan.description}</p>
            <p className="mt-5">
              <span className="display text-4xl">{price ? formatMoney(price.amountMinor, price.currency) : '–'}</span>
              <span className="label ml-2 text-muted-foreground">/ {interval === 'MONTH' ? 'month' : 'year'}</span>
            </p>
            <ul className="mt-6 flex-1 space-y-2 text-sm">
              {limitLines(plan.limits).map((line) => (
                <li key={line} className="flex gap-2">
                  <span aria-hidden className="mt-2 h-1 w-1 shrink-0 rounded-full bg-foreground" />
                  {line}
                </li>
              ))}
            </ul>
            {action && (
              <div className="mt-6 space-y-2">
                <Button
                  className="w-full"
                  variant={popular ? 'default' : 'outline'}
                  disabled={isCurrent || unavailable || Boolean(action.disabledReason) || action.busyCode === plan.code}
                  onClick={() => action.onSelect(plan)}
                  data-testid={`select-${plan.code}`}
                >
                  {isCurrent ? 'Current plan' : action.busyCode === plan.code ? 'Working…' : action.label(plan)}
                </Button>
                {unavailable && <p className="text-xs text-muted-foreground">Not available to purchase yet.</p>}
                {!unavailable && isCurrentPlanOtherInterval && <p className="text-xs text-muted-foreground">You are on the {current?.interval === 'MONTH' ? 'monthly' : 'yearly'} option.</p>}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
