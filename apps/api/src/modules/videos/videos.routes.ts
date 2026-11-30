import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import { validate } from '../../common/middleware/validate';
import { workspaceOnlyParams } from '../uploads/uploads.validation';
import type { VideosController } from './videos.controller';
import { downloadQuery, listVideosQuery, videoParams } from './videos.service';

/** Mounted at /workspaces/:workspaceId/videos. */
export function createVideosRouter(deps: {
  controller: VideosController;
  guard: (minimumRole: WorkspaceRole) => RequestHandler;
}): Router {
  const { controller: c, guard } = deps;
  const router = Router({ mergeParams: true });

  router.get('/', validate({ params: workspaceOnlyParams, query: listVideosQuery }), guard('VIEWER'), c.list);
  router.get('/:videoId', validate({ params: videoParams }), guard('VIEWER'), c.get);
  router.get(
    '/:videoId/download-url',
    validate({ params: videoParams, query: downloadQuery }),
    guard('VIEWER'),
    c.downloadUrl,
  );
  router.delete('/:videoId', validate({ params: videoParams }), guard('EDITOR'), c.delete);

  return router;
}
