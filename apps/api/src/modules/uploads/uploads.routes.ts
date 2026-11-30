import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import { validate } from '../../common/middleware/validate';
import type { UploadsController } from './uploads.controller';
import { initUploadBody, listUploadsQuery, uploadParams, urlsBody, workspaceOnlyParams } from './uploads.validation';

/** Mounted at /workspaces/:workspaceId/uploads. Uploading requires EDITOR or above. */
export function createUploadsRouter(deps: {
  controller: UploadsController;
  guard: (minimumRole: WorkspaceRole) => RequestHandler;
}): Router {
  const { controller: c, guard } = deps;
  const router = Router({ mergeParams: true });
  const editor = guard('EDITOR');

  router.post('/', validate({ params: workspaceOnlyParams, body: initUploadBody }), editor, c.init);
  router.get('/', validate({ params: workspaceOnlyParams, query: listUploadsQuery }), editor, c.listActive);
  router.get('/:uploadId', validate({ params: uploadParams }), editor, c.get);
  router.post('/:uploadId/urls', validate({ params: uploadParams, body: urlsBody }), editor, c.urls);
  router.post('/:uploadId/complete', validate({ params: uploadParams }), editor, c.complete);
  router.post('/:uploadId/abort', validate({ params: uploadParams }), editor, c.abort);

  return router;
}
