'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { BillingInterval } from '@clipo/shared-types';
import { IntervalToggle, PlanCards, yearlySavingPercent } from './plan-cards';
import { usePlans } from './use-billing';

/** Public pricing page, rendered from the same plan catalogue the API sells from. */
export function PricingView() {
  const router = useRouter();
  const plans = usePlans();
  const [interval, setInterval_] = useState<BillingInterval>('MONTH');

  return (
    <div className="frame px-6 py-16 sm:py-24">
      <div className="mx-auto max-w-2xl text-center">
        <h1 className="display text-5xl sm:text-6xl">Pricing</h1>
        <p className="mt-6 text-lg text-muted-foreground">
          Three plans, all paid. Pick the processing time and team size you need, and change it any time.
        </p>
        {plans.data && (
          <div className="mt-8">
            <IntervalToggle value={interval} onChange={setInterval_} savingPercent={yearlySavingPercent(plans.data)} />
          </div>
        )}
      </div>

      <div className="mt-12">
        {plans.isPending && <p className="text-center text-sm text-muted-foreground">Loading plans…</p>}
        {plans.isError && <p role="alert" className="text-center text-sm text-destructive">Could not load plans right now.</p>}
        {plans.data && (
          <PlanCards
            plans={plans.data}
            interval={interval}
            action={{ label: (p) => `Get ${p.name}`, onSelect: () => router.push('/register') }}
          />
        )}
      </div>
      <p className="mt-8 text-center text-sm text-muted-foreground">
        Already have an account?{' '}
        <Link href="/billing" className="text-foreground underline underline-offset-4">
          Manage your plan
        </Link>
      </p>
    </div>
  );
}
