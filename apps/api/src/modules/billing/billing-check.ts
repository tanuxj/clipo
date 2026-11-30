/*
 * CLI: `pnpm billing:check [--checkout]`
 *
 * Verifies the real Dodo setup with YOUR credentials (nothing here can be tested without them):
 *   - the API key works and every configured product exists,
 *   - each product is a recurring subscription whose price and billing interval match what Clipo displays,
 *   - with --checkout: a real hosted checkout can be created (no payment is taken; open the URL to try test mode).
 * Exit code 1 if anything is wrong.
 */
import type { BillingInterval } from '@clipo/shared-types';
import { getEnv } from '../../config/env';
import { createDodoClient } from '../../integrations/payments/dodo/dodo.provider';
import { closeSequelize, getSequelize } from '../../database/sequelize';
import { BillingRepository } from './billing.repository';
import { syncPlanProducts } from './sync-plans';
import type { PlanPriceRecord } from './billing.types';

interface DodoProductLike {
  name?: string | null;
  is_recurring: boolean;
  price: {
    type: string;
    price?: number;
    currency?: string;
    payment_frequency_count?: number;
    payment_frequency_interval?: string;
  };
}

const EXPECTED_INTERVAL: Record<BillingInterval, string> = { MONTH: 'Month', YEAR: 'Year' };

/** Differences between what Clipo shows for a plan price and what Dodo will actually charge. Empty = consistent. */
export function compareProduct(price: Pick<PlanPriceRecord, 'amountMinor' | 'currency' | 'interval'>, product: DodoProductLike): string[] {
  const problems: string[] = [];
  if (!product.is_recurring || product.price.type !== 'recurring_price') {
    return ['product is not a recurring subscription'];
  }
  if (product.price.price !== price.amountMinor) {
    problems.push(`price differs: Dodo charges ${product.price.price}, Clipo shows ${price.amountMinor} (minor units)`);
  }
  if ((product.price.currency ?? '').toUpperCase() !== price.currency.toUpperCase()) {
    problems.push(`currency differs: Dodo ${product.price.currency}, Clipo ${price.currency}`);
  }
  if (product.price.payment_frequency_interval !== EXPECTED_INTERVAL[price.interval] || product.price.payment_frequency_count !== 1) {
    problems.push(`billing interval differs: Dodo bills every ${product.price.payment_frequency_count} ${product.price.payment_frequency_interval}, expected every 1 ${EXPECTED_INTERVAL[price.interval]}`);
  }
  return problems;
}

async function main(): Promise<void> {
  const env = getEnv();
  if (!env.DODO_API_KEY) throw new Error('DODO_API_KEY is not set.');
  if (!env.DODO_WEBHOOK_SECRET) console.warn('! DODO_WEBHOOK_SECRET is not set: webhooks cannot be verified.');
  console.log(`Dodo environment: ${env.DODO_ENVIRONMENT}`);

  const repo = new BillingRepository(getSequelize());
  const synced = await syncPlanProducts(repo, env);
  console.log(`Product ids from config: ${synced.configured}/6 set, ${synced.changed} updated in the database.\n`);

  const client = createDodoClient(env);
  let failures = 0;
  for (const plan of await repo.listPlans()) {
    for (const price of plan.prices) {
      const label = `${plan.name} ${price.interval.toLowerCase()}`.padEnd(16);
      if (!price.providerProductId) {
        console.log(`- ${label} not configured (set the DODO_PRODUCT_* variable)`);
        failures++;
        continue;
      }
      try {
        const product = await client.products.retrieve(price.providerProductId);
        const problems = compareProduct(price, product as unknown as DodoProductLike);
        console.log(`${problems.length ? 'x' : 'ok'} ${label} ${price.providerProductId}${problems.length ? '\n    ' + problems.join('\n    ') : ''}`);
        if (problems.length) failures++;
      } catch (err) {
        console.log(`x  ${label} ${price.providerProductId}: ${(err as Error).message}`);
        failures++;
      }
    }
  }

  if (process.argv.includes('--checkout')) {
    const price = await repo.findPrice('pro', 'MONTH');
    if (!price?.providerProductId) {
      console.log('\nSkipping --checkout: Pro monthly has no product id.');
    } else {
      const session = await client.checkoutSessions.create({
        product_cart: [{ product_id: price.providerProductId, quantity: 1 }],
        customer: { email: 'billing-check@example.com', name: 'Billing Check' },
        return_url: `${env.APP_URL.replace(/\/$/, '')}/billing?checkout=return`,
        metadata: { check: 'true' },
      });
      console.log(`\nCheckout created: ${session.checkout_url ?? '(no url)'}  (no payment taken)`);
    }
  }

  console.log(failures ? `\n${failures} problem(s) found.` : '\nEverything matches.');
  console.log('Reminder: webhook delivery cannot be checked from here. Add the endpoint in the Dodo dashboard, complete a test purchase, and confirm the subscription turns active in Clipo.');
  if (failures) process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => void closeSequelize());
}
