import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import { validate } from '../../common/middleware/validate';
import { workspaceOnlyParams } from '../uploads/uploads.validation';
import { requireWorkspace } from '../../common/guards/auth.guards';
import type { ProcessingService } from '../processing/processing.service';
import { EXPORT_CONTENT_TYPES } from '../transcripts/transcript.format';
import { scenesQuery, type ScenesService } from '../scenes/scenes.service';
import { setStatusBody, type HighlightsService } from '../highlights/highlights.service';
import { z } from 'zod';
import { exportQuery, transcriptQuery, type TranscriptsService } from '../transcripts/transcripts.service';
import type { VideosController } from './videos.controller';
import { downloadQuery, listVideosQuery, videoParams } from './videos.service';

/** Mounted at /workspaces/:workspaceId/videos. */
export function createVideosRouter(deps: {
  controller: VideosController;
  processing: ProcessingService;
  transcripts: TranscriptsService;
  scenes: ScenesService;
  highlights: HighlightsService;
  guard: (minimumRole: WorkspaceRole) => RequestHandler;
}): Router {
  const { controller: c, guard, processing, transcripts, scenes, highlights } = deps;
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
  // Scenes with their frames (signed thumbnail URLs) and any visual analysis.
  router.get('/:videoId/scenes', validate({ params: videoParams, query: scenesQuery }), guard('VIEWER'), async (req, res) => {
    const { videoId } = req.validated.params as { videoId: string };
    const { offset, limit } = req.validated.query as { offset: number; limit: number };
    res.json({ data: await scenes.list(requireWorkspace(req), videoId, offset, limit) });
  });
  // Ranked highlight candidates with their explainable scores, and the one action on them: select or dismiss.
  router.get('/:videoId/highlights', validate({ params: videoParams }), guard('VIEWER'), async (req, res) => {
    const { videoId } = req.validated.params as { videoId: string };
    res.json({ data: await highlights.list(requireWorkspace(req), videoId) });
  });
  router.patch(
    '/:videoId/highlights/:highlightId',
    validate({ params: videoParams.extend({ highlightId: z.uuid() }), body: setStatusBody }),
    guard('EDITOR'),
    async (req, res) => {
      const { videoId, highlightId } = req.validated.params as { videoId: string; highlightId: string };
      const { status } = req.validated.body as z.infer<typeof setStatusBody>;
      res.json({ data: await highlights.setStatus(requireWorkspace(req), videoId, highlightId, status) });
    },
  );
  // Transcript: paged for the viewer, and exports for people who want the text or subtitles.
  router.get('/:videoId/transcript', validate({ params: videoParams, query: transcriptQuery }), guard('VIEWER'), async (req, res) => {
    const { videoId } = req.validated.params as { videoId: string };
    const { offset, limit } = req.validated.query as { offset: number; limit: number };
    res.json({ data: await transcripts.get(requireWorkspace(req), videoId, offset, limit) });
  });
  router.get('/:videoId/transcript/export', validate({ params: videoParams, query: exportQuery }), guard('VIEWER'), async (req, res) => {
    const { videoId } = req.validated.params as { videoId: string };
    const { format } = req.validated.query as { format: 'txt' | 'srt' | 'vtt' };
    const { body, fileName } = await transcripts.export(requireWorkspace(req), videoId, format);
    res.setHeader('Content-Type', EXPORT_CONTENT_TYPES[format]);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(body);
  });
  router.delete('/:videoId', validate({ params: videoParams }), guard('EDITOR'), c.delete);

  return router;
}
