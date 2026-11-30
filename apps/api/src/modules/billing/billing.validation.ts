import { z } from 'zod';
import { BILLING_INTERVALS, PLAN_CODES } from '@clipo/shared-types';
import { paginationQuery } from '../../common/utils/pagination';

export const planSelectionBody = z.object({
  planCode: z.enum(PLAN_CODES),
  interval: z.enum(BILLING_INTERVALS),
});

export const billingParams = z.object({ workspaceId: z.uuid() });
export const paymentParams = z.object({ workspaceId: z.uuid(), paymentId: z.uuid() });
export const paymentsQuery = z.object({ ...paginationQuery });

export type PlanSelectionBody = z.infer<typeof planSelectionBody>;
export type PaymentsQuery = z.infer<typeof paymentsQuery>;
