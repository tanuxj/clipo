import type { Env } from '../../config/env';
import { DodoPaymentProvider, createDodoClient, createDodoProvider } from './dodo/dodo.provider';
import { FakeDodoApi } from './dodo/fake-dodo-api';
import type { PaymentProvider } from './payment-provider';

export * from './payment-provider';

/**
 * Chooses the payment provider from configuration. Returns null when billing is not configured:
 * the app still runs, but no one can subscribe, so paid features simply stay locked.
 */
export function createPaymentProvider(env: Env): PaymentProvider | null {
  if (env.PAYMENTS_MODE === 'fake') {
    const fake = new FakeDodoApi();
    const client = createDodoClient(env);
    return new DodoPaymentProvider(fake, (body, headers) => {
      const event = client.webhooks.unwrap(body, { headers, key: env.DODO_WEBHOOK_SECRET });
      if (event.type.startsWith('subscription.')) fake.remember((event as { data: Parameters<FakeDodoApi['remember']>[0] }).data);
      return event;
    });
  }
  if (env.DODO_API_KEY) return createDodoProvider(env);
  return null;
}
