import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import { validate } from '../../common/middleware/validate';
import type { BillingController } from './billing.controller';
import { billingParams, paymentParams, paymentsQuery, planSelectionBody } from './billing.validation';

/** GET /billing/plans: public, so the marketing pricing page can show the real catalogue. */
export function createPublicBillingRouter(controller: BillingController): Router {
  const router = Router();
  router.get('/plans', controller.plans);
  return router;
}

/**
 * Mounted at /workspaces/:workspaceId/billing. Anyone in the workspace can see the plan and usage;
 * everything that spends money or exposes payment history needs ADMIN or above.
 */
export function createBillingRouter(deps: {
  controller: BillingController;
  guard: (minimumRole: WorkspaceRole) => RequestHandler;
}): Router {
  const { controller: c, guard } = deps;
  const router = Router({ mergeParams: true });
  const params = validate({ params: billingParams });
  const admin = guard('ADMIN');

  router.get('/', params, guard('VIEWER'), c.overview);
  router.post('/checkout', validate({ params: billingParams, body: planSelectionBody }), admin, c.checkout);
  router.post('/change-plan', validate({ params: billingParams, body: planSelectionBody }), admin, c.changePlan);
  router.post('/cancel', params, admin, c.cancel);
  router.post('/resume', params, admin, c.resume);
  router.post('/portal', params, admin, c.portal);
  router.post('/refresh', params, admin, c.refresh);
  router.get('/payments', validate({ params: billingParams, query: paymentsQuery }), admin, c.payments);
  router.get('/payments/:paymentId/invoice', validate({ params: paymentParams }), admin, c.invoice);

  return router;
}
