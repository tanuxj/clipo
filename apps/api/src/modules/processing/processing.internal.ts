import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { UnauthorizedError, ValidationError } from '../../common/errors';
import { validate } from '../../common/middleware/validate';
import type { ProcessingService } from './processing.service';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Bearer-token check for the worker API. Compares fixed-length digests so timing reveals nothing. */
export function requireInternalToken(expected: string): RequestHandler {
  const expectedDigest = digest(expected);
  return (req, _res, next) => {
    const header = req.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!presented || !timingSafeEqual(digest(presented), expectedDigest)) return next(new UnauthorizedError());
    next();
  };
}

const jobParams = z.object({ jobId: z.uuid() });
const chunkParams = z.object({ jobId: z.uuid(), index: z.coerce.number().int().min(0).max(1000) });
const windowParams = z.object({ jobId: z.uuid(), index: z.coerce.number().int().min(0).max(2000) });
const frameParams = z.object({ jobId: z.uuid(), frameId: z.uuid() });
const claim = { workerId: z.string().min(1).max(128), attempt: z.number().int().min(1) };
const startBody = z.object({ workerId: claim.workerId });
const progressBody = z.object({ ...claim, progress: z.number().min(0).max(100) });
const completeBody = z.object({ ...claim, result: z.unknown() });
const failBody = z.object({
  ...claim,
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(2000),
  retryable: z.boolean(),
});

/**
 * Worker protocol, mounted at /internal/v1/jobs. Never exposed through the public proxy: nginx only
 * forwards /api/. The bearer token is the only credential, so these routes sit outside CSRF and rate limits by design.
 */
export function createInternalJobsRouter(service: ProcessingService, token: string): Router {
  const router = Router();
  router.use(requireInternalToken(token));

  const ok = (res: Response, data: unknown) => res.json({ data });
  const body = <T>(req: Request) => req.validated.body as T;
  const jobId = (req: Request) => (req.validated.params as { jobId: string }).jobId;

  router.post('/:jobId/start', validate({ params: jobParams, body: startBody }), async (req, res) =>
    ok(res, await service.startJob(jobId(req), body<z.infer<typeof startBody>>(req).workerId)),
  );
  router.post('/:jobId/progress', validate({ params: jobParams, body: progressBody }), async (req, res) => {
    const b = body<z.infer<typeof progressBody>>(req);
    ok(res, await service.reportProgress(jobId(req), { workerId: b.workerId, attempt: b.attempt }, b.progress));
  });
  // One transcribed chunk (stage `transcription`). Stored at once so a retry does not redo paid work.
  router.post('/:jobId/chunks/:index', validate({ params: chunkParams }), async (req, res) => {
    const { jobId: id, index } = req.validated.params as { jobId: string; index: number };
    const raw = req.body as { workerId?: unknown; attempt?: unknown };
    if (typeof raw?.workerId !== 'string' || typeof raw?.attempt !== 'number') {
      throw new ValidationError('workerId and attempt are required');
    }
    ok(res, await service.submitChunk(id, { workerId: raw.workerId, attempt: raw.attempt }, index, req.body));
  });
  // Scene stage: the worker learns how many frames it has, then asks for that many upload URLs.
  router.post('/:jobId/frame-urls', validate({ params: jobParams }), async (req, res) => {
    const id = (req.validated.params as { jobId: string }).jobId;
    ok(res, await service.frameUrls(id, req.body));
  });
  // Visual stage: one frame's validated analysis (or recorded failure), saved at once so a retry skips it.
  router.post('/:jobId/frames/:frameId/analysis', validate({ params: frameParams }), async (req, res) => {
    const p = req.validated.params as { jobId: string; frameId: string };
    ok(res, await service.submitAnalysis(p.jobId, p.frameId, req.body));
  });
  // Highlight stage: one transcript window's proposals, saved at once so a retry skips it.
  router.post('/:jobId/windows/:index', validate({ params: windowParams }), async (req, res) => {
    const p = req.validated.params as { jobId: string; index: number };
    ok(res, await service.submitWindow(p.jobId, p.index, req.body));
  });
  router.post('/:jobId/complete', validate({ params: jobParams, body: completeBody }), async (req, res) => {
    const b = body<z.infer<typeof completeBody>>(req);
    ok(res, await service.completeJob(jobId(req), { workerId: b.workerId, attempt: b.attempt }, b.result));
  });
  router.post('/:jobId/fail', validate({ params: jobParams, body: failBody }), async (req, res) => {
    const b = body<z.infer<typeof failBody>>(req);
    ok(res, await service.failJob(jobId(req), { workerId: b.workerId, attempt: b.attempt }, { code: b.code, message: b.message, retryable: b.retryable }));
  });
  return router;
}
