import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import { validate } from '../../common/middleware/validate';
import { workspaceOnlyParams } from '../uploads/uploads.validation';
import { requireWorkspace } from '../../common/guards/auth.guards';
import type { ProcessingService } from '../processing/processing.service';
import type { VideosController } from './videos.controller';
import { downloadQuery, listVideosQuery, videoParams } from './videos.service';

/** Mounted at /workspaces/:workspaceId/videos. */
export function createVideosRouter(deps: {
  controller: VideosController;
  processing: ProcessingService;
  guard: (minimumRole: WorkspaceRole) => RequestHandler;
}): Router {
  const { controller: c, guard, processing } = deps;
  const router = Router({ mergeParams: true });

  router.get('/', validate({ params: workspaceOnlyParams, query: listVideosQuery }), guard('VIEWER'), c.list);
  router.get('/:videoId', validate({ params: videoParams }), guard('VIEWER'), c.get);
  router.get(
    '/:videoId/download-url',
    validate({ params: videoParams, query: downloadQuery }),
    guard('VIEWER'),
    c.downloadUrl,
  );
  // Pipeline status for one video (any member), and the two user actions on it.
  router.get('/:videoId/processing', validate({ params: videoParams }), guard('VIEWER'), async (req, res) => {
    const { videoId } = req.validated.params as { videoId: string };
    res.json({ data: await processing.get(requireWorkspace(req), videoId) });
  });
  router.post('/:videoId/processing/cancel', validate({ params: videoParams }), guard('EDITOR'), async (req, res) => {
    const { videoId } = req.validated.params as { videoId: string };
    res.json({ data: await processing.cancel(requireWorkspace(req), videoId) });
  });
  router.post('/:videoId/processing/retry', validate({ params: videoParams }), guard('EDITOR'), async (req, res) => {
    const { videoId } = req.validated.params as { videoId: string };
    res.json({ data: await processing.retry(requireWorkspace(req), videoId) });
  });
  router.delete('/:videoId', validate({ params: videoParams }), guard('EDITOR'), c.delete);

  return router;
}
