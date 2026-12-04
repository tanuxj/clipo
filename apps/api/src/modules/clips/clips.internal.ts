import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../../common/middleware/validate';
import { requireInternalToken } from '../processing/processing.internal';
import type { ClipsService } from './clips.service';

const params = z.object({ jobId: z.uuid() });
const claim = { workerId: z.string().min(1).max(128), attempt: z.number().int().min(1) };
const startBody = z.object({ workerId: claim.workerId });
const progressBody = z.object({ ...claim, progress: z.number().min(0).max(100) });
const completeBody = z.object({ ...claim, result: z.unknown() });
const failBody = z.object({ ...claim, code: z.string().min(1).max(64), message: z.string().min(1).max(2000), retryable: z.boolean() });

/**
 * Worker protocol for renders, mounted at /internal/v1/renders. Same shape as /internal/v1/jobs so the same worker
 * runner drives it (the clip id plays the part of the job id), but a separate surface: it can only touch clips.
 */
export function createInternalRendersRouter(service: ClipsService, token: string): Router {
  const router = Router();
  router.use(requireInternalToken(token));
  const ok = (res: Response, data: unknown) => res.json({ data });
  const body = <T>(req: Request) => req.validated.body as T;
  const id = (req: Request) => (req.validated.params as { jobId: string }).jobId;

  router.post('/:jobId/start', validate({ params, body: startBody }), async (req, res) =>
    ok(res, await service.start(id(req), body<z.infer<typeof startBody>>(req).workerId)),
  );
  router.post('/:jobId/progress', validate({ params, body: progressBody }), async (req, res) => {
    const b = body<z.infer<typeof progressBody>>(req);
    ok(res, await service.progress(id(req), { workerId: b.workerId, attempt: b.attempt }, b.progress));
  });
  router.post('/:jobId/complete', validate({ params, body: completeBody }), async (req, res) => {
    const b = body<z.infer<typeof completeBody>>(req);
    ok(res, await service.complete(id(req), { workerId: b.workerId, attempt: b.attempt }, b.result));
  });
  router.post('/:jobId/fail', validate({ params, body: failBody }), async (req, res) => {
    const b = body<z.infer<typeof failBody>>(req);
    ok(res, await service.fail(id(req), { workerId: b.workerId, attempt: b.attempt }, { code: b.code, message: b.message, retryable: b.retryable }));
  });
  return router;
}
