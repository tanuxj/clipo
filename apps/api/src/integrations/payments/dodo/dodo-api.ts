import type DodoPayments from 'dodopayments';

type Client = DodoPayments;
type CheckoutCreateParams = Parameters<Client['checkoutSessions']['create']>[0];
type CheckoutCreateResult = Awaited<ReturnType<Client['checkoutSessions']['create']>>;
type SubscriptionUpdateParams = Parameters<Client['subscriptions']['update']>[1];
type SubscriptionChangePlanParams = Parameters<Client['subscriptions']['changePlan']>[1];
type SubscriptionResult = Awaited<ReturnType<Client['subscriptions']['retrieve']>>;

/**
 * The only Dodo API calls Clipo makes, typed from the official SDK. The real SDK client satisfies
 * this structurally; an in-memory fake implements it for local development and tests.
 */
export interface DodoApi {
  checkoutSessions: { create(body: CheckoutCreateParams): PromiseLike<CheckoutCreateResult> };
  subscriptions: {
    retrieve(subscriptionId: string): PromiseLike<SubscriptionResult>;
    update(subscriptionId: string, body: SubscriptionUpdateParams): PromiseLike<SubscriptionResult>;
    changePlan(subscriptionId: string, body: SubscriptionChangePlanParams): PromiseLike<unknown>;
  };
  customers: { customerPortal: { create(customerId: string): PromiseLike<{ link: string }> } };
  invoices: { payments: { retrieve(paymentId: string): PromiseLike<Response> } };
}
