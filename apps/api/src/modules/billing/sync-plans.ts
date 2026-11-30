import type { BillingInterval, PlanCode } from '@clipo/shared-types';
import type { Env } from '../../config/env';
import type { BillingRepository } from './billing.repository';

const VARIABLES: { planCode: PlanCode; interval: BillingInterval; key: keyof Env }[] = [
  { planCode: 'basic', interval: 'MONTH', key: 'DODO_PRODUCT_BASIC_MONTHLY' },
  { planCode: 'basic', interval: 'YEAR', key: 'DODO_PRODUCT_BASIC_YEARLY' },
  { planCode: 'pro', interval: 'MONTH', key: 'DODO_PRODUCT_PRO_MONTHLY' },
  { planCode: 'pro', interval: 'YEAR', key: 'DODO_PRODUCT_PRO_YEARLY' },
  { planCode: 'agency', interval: 'MONTH', key: 'DODO_PRODUCT_AGENCY_MONTHLY' },
  { planCode: 'agency', interval: 'YEAR', key: 'DODO_PRODUCT_AGENCY_YEARLY' },
];

/**
 * Copies Dodo product ids from configuration into plan_prices (the database is what billing reads at runtime).
 * Run at startup and by `pnpm billing:sync-plans`. Variables left empty are skipped, never cleared.
 */
export async function syncPlanProducts(repo: BillingRepository, env: Env): Promise<{ configured: number; changed: number }> {
  const entries = VARIABLES.flatMap((v) => {
    const productId = String(env[v.key] ?? '').trim();
    return productId ? [{ planCode: v.planCode, interval: v.interval, productId }] : [];
  });
  const changed = await repo.syncProductIds(entries);
  return { configured: entries.length, changed };
}
