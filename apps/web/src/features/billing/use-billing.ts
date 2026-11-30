'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BillingInterval, BillingOverviewDto, Page, PaymentDto, PlanCode, PlanDto, SubscriptionDto } from '@clipo/shared-types';
import { apiRequest } from '@/lib/api-client';
import { env } from '@/lib/env';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';

/** Public: the same catalogue the API sells from, so the page never shows a plan that cannot be bought. */
export function usePlans() {
  return useQuery({
    queryKey: ['billing', 'plans'],
    queryFn: () => apiRequest<PlanDto[]>('/billing/plans'),
    staleTime: 5 * 60_000,
  });
}

export function useBillingOverview(options: { pollMs?: number | false } = {}) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['billing', ws?.id, 'overview'],
    queryFn: () => apiRequest<BillingOverviewDto>(`/workspaces/${ws!.id}/billing`),
    enabled: Boolean(ws),
    refetchInterval: options.pollMs ?? false,
  });
}

export function usePayments(page: number, enabled: boolean, pollMs: number | false = false) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['billing', ws?.id, 'payments', page],
    queryFn: () => apiRequest<Page<PaymentDto>>(`/workspaces/${ws!.id}/billing/payments?pageSize=5&page=${page}`),
    enabled: Boolean(ws) && enabled,
    placeholderData: keepPreviousData,
    // Payments arrive by webhook, so while waiting on a checkout the list must keep up with the plan status.
    refetchInterval: pollMs,
  });
}

export function invoiceUrl(workspaceId: string, paymentId: string): string {
  return `${env.NEXT_PUBLIC_API_URL}/workspaces/${workspaceId}/billing/payments/${paymentId}/invoice`;
}

function useBillingMutation<TInput, TResult>(path: string, afterSuccess?: (result: TResult) => void) {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: TInput | undefined) =>
      apiRequest<TResult>(`/workspaces/${ws!.id}/billing/${path}`, { method: 'POST', body, timeoutMs: 30_000 }),
    onSuccess: (result) => {
      void client.invalidateQueries({ queryKey: ['billing'] });
      afterSuccess?.(result);
    },
  });
}

export type PlanSelection = { planCode: PlanCode; interval: BillingInterval };

/** Redirects to the provider's hosted checkout. Nothing is activated here: only the provider's webhook does that. */
export function useCheckout() {
  return useBillingMutation<PlanSelection, { checkoutUrl: string }>('checkout', (r) => window.location.assign(r.checkoutUrl));
}
export const useChangePlan = () => useBillingMutation<PlanSelection, { status: 'requested' }>('change-plan');
export const useCancelSubscription = () => useBillingMutation<undefined, SubscriptionDto>('cancel');
export const useResumeSubscription = () => useBillingMutation<undefined, SubscriptionDto>('resume');
export const useRefreshSubscription = () => useBillingMutation<undefined, SubscriptionDto>('refresh');
export function usePortal() {
  return useBillingMutation<undefined, { url: string }>('portal', (r) => window.location.assign(r.url));
}
