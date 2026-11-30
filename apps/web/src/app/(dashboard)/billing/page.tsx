import type { Metadata } from 'next';
import { Suspense } from 'react';
import { BillingView } from '@/features/billing/billing-view';

export const metadata: Metadata = { title: 'Billing' };

export default function BillingPage() {
  // useSearchParams (for ?checkout=return) needs a Suspense boundary during static rendering.
  return (
    <Suspense>
      <BillingView />
    </Suspense>
  );
}
