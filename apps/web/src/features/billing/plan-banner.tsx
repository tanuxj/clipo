'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useBillingOverview } from './use-billing';

/**
 * Shown across the app when the workspace cannot do paid things. It reflects server state only: the
 * entitlement comes from the API, which derives it from provider-confirmed subscription data.
 */
export function PlanBanner() {
  const pathname = usePathname();
  const { data } = useBillingOverview();
  if (!data || data.entitled || pathname.startsWith('/billing')) return null;

  const status = data.subscription?.status;
  const message = !data.subscription
    ? 'Choose a plan to create projects and upload videos.'
    : status === 'ON_HOLD' || status === 'FAILED'
      ? 'Your payment failed, so new uploads and projects are paused. Update your payment method to continue.'
      : 'Your subscription is not active, so new uploads and projects are paused.';

  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-accent/40 px-6 py-3 text-sm" data-testid="plan-banner">
      <p>{message} Your existing videos stay available.</p>
      <Link href="/billing" className="label underline underline-offset-4">
        {data.subscription ? 'Fix billing' : 'View plans'}
      </Link>
    </div>
  );
}
