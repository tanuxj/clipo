import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import type { z } from 'zod';
import { validate } from '../../common/middleware/validate';
import { requireWorkspace } from '../../common/guards/auth.guards';
import { workspaceOnlyParams } from '../uploads/uploads.validation';
import {
  captionExportQuery,
  clipDownloadQuery,
  clipParams,
  createClipBody,
  listClipsQuery,
  updateClipBody,
  type ClipsService,
  type CreateClipBody,
  type ListClipsQuery,
  type UpdateClipBody,
} from './clips.service';

/** Mounted at /workspaces/:workspaceId/clips. */
export function createClipsRouter(deps: { service: ClipsService; guard: (minimumRole: WorkspaceRole) => RequestHandler }): Router {
  const { service, guard } = deps;
  const router = Router({ mergeParams: true });
  const clipId = (req: { validated: { params?: unknown } }) => (req.validated.params as { clipId: string }).clipId;

  router.post('/', validate({ params: workspaceOnlyParams, body: createClipBody }), guard('EDITOR'), async (req, res) => {
    res.status(201).json({ data: await service.create(requireWorkspace(req), req.validated.body as CreateClipBody) });
  });
  router.get('/', validate({ params: workspaceOnlyParams, query: listClipsQuery }), guard('VIEWER'), async (req, res) => {
    res.json({ data: await service.list(requireWorkspace(req), req.validated.query as ListClipsQuery) });
  });
  router.get('/:clipId', validate({ params: clipParams }), guard('VIEWER'), async (req, res) => {
    res.json({ data: await service.get(requireWorkspace(req), clipId(req)) });
  });
  router.patch('/:clipId', validate({ params: clipParams, body: updateClipBody }), guard('EDITOR'), async (req, res) => {
    res.json({ data: await service.update(requireWorkspace(req), clipId(req), req.validated.body as UpdateClipBody) });
  });
  router.post('/:clipId/render', validate({ params: clipParams }), guard('EDITOR'), async (req, res) => {
    res.json({ data: await service.render(requireWorkspace(req), clipId(req)) });
  });
  router.post('/:clipId/cancel', validate({ params: clipParams }), guard('EDITOR'), async (req, res) => {
    res.json({ data: await service.cancel(requireWorkspace(req), clipId(req)) });
  });
  router.delete('/:clipId', validate({ params: clipParams }), guard('EDITOR'), async (req, res) => {
    await service.delete(requireWorkspace(req), clipId(req));
    res.status(204).end();
  });
  router.get('/:clipId/download-url', validate({ params: clipParams, query: clipDownloadQuery }), guard('VIEWER'), async (req, res) => {
    const { inline } = req.validated.query as z.infer<typeof clipDownloadQuery>;
    res.json({ data: await service.downloadUrl(requireWorkspace(req), clipId(req), inline) });
  });
  router.get('/:clipId/captions/export', validate({ params: clipParams, query: captionExportQuery }), guard('VIEWER'), async (req, res) => {
    const { format } = req.validated.query as z.infer<typeof captionExportQuery>;
    const { body, fileName, contentType } = await service.captionExport(requireWorkspace(req), clipId(req), format);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(body);
  });
  return router;
}
