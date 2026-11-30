import { pipeline } from 'node:stream';
import type { Request, RequestHandler, Response } from 'express';
import { requireWorkspace } from '../../common/guards/auth.guards';
import { getLogger } from '../../common/logger/logger';
import { WebhookVerificationError } from '../../integrations/payments/payment-provider';
import type { BillingService } from './billing.service';
import type { PaymentsQuery, PlanSelectionBody } from './billing.validation';
import type { WebhookService } from './webhook.service';

export class BillingController {
  constructor(private readonly service: BillingService) {}

  plans = async (_req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.listPlans() });
  };

  overview = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.overview(requireWorkspace(req)) });
  };

  checkout = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json({ data: await this.service.createCheckout(requireWorkspace(req), req.validated.body as PlanSelectionBody) });
  };

  changePlan = async (req: Request, res: Response): Promise<void> => {
    // 202: the provider applies the change asynchronously and confirms it by webhook.
    res.status(202).json({ data: await this.service.changePlan(requireWorkspace(req), req.validated.body as PlanSelectionBody) });
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.setCancellation(requireWorkspace(req), true) });
  };

  resume = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.setCancellation(requireWorkspace(req), false) });
  };

  portal = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.createPortalSession(requireWorkspace(req)) });
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.refresh(requireWorkspace(req)) });
  };

  payments = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize } = req.validated.query as PaymentsQuery;
    res.json({ data: await this.service.listPayments(requireWorkspace(req), page, pageSize) });
  };

  invoice = async (req: Request, res: Response): Promise<void> => {
    const { paymentId } = req.validated.params as { paymentId: string };
    const file = await this.service.invoice(requireWorkspace(req), paymentId);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', 'attachment; filename="invoice.pdf"');
    res.setHeader('Cache-Control', 'private, no-store');
    pipeline(file.body, res, (err) => {
      if (err) getLogger().warn({ err: err.message }, 'invoice stream interrupted');
    });
  };
}

/**
 * POST /api/v1/webhooks/dodo. Mounted with express.raw() BEFORE the JSON parser: signatures are computed
 * over the exact bytes the provider sent, so the body must not be parsed or re-serialised first.
 */
export function createWebhookHandler(service: WebhookService | null): RequestHandler {
  return async (req, res) => {
    if (!service) {
      res.status(503).json({ error: { code: 'BILLING_NOT_CONFIGURED', message: 'Billing is not configured.' } });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: { code: 'INVALID_BODY', message: 'Expected a raw request body.' } });
      return;
    }
    const headers: Record<string, string> = {};
    for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    try {
      const result = await service.handle(req.body.toString('utf8'), headers);
      res.status(200).json({ received: true, status: result.status });
    } catch (err) {
      if (err instanceof WebhookVerificationError) {
        res.status(400).json({ error: { code: 'INVALID_SIGNATURE', message: 'Webhook signature could not be verified.' } });
        return;
      }
      throw err; // transient: 500 so the provider redelivers
    }
  };
}
