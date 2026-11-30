import type { Request, Response } from 'express';
import { requireWorkspace } from '../../common/guards/auth.guards';
import type { ListVideosQuery, VideosService } from './videos.service';

export class VideosController {
  constructor(private readonly service: VideosService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.list(requireWorkspace(req), req.validated.query as ListVideosQuery) });
  };

  get = async (req: Request, res: Response): Promise<void> => {
    const { videoId } = req.validated.params as { videoId: string };
    res.json({ data: await this.service.get(requireWorkspace(req), videoId) });
  };

  downloadUrl = async (req: Request, res: Response): Promise<void> => {
    const { videoId } = req.validated.params as { videoId: string };
    const { inline } = req.validated.query as { inline: boolean };
    res.json({ data: await this.service.downloadUrl(requireWorkspace(req), videoId, inline) });
  };

  delete = async (req: Request, res: Response): Promise<void> => {
    const { videoId } = req.validated.params as { videoId: string };
    await this.service.delete(requireWorkspace(req), videoId);
    res.status(204).end();
  };
}
