import type { Request, Response } from 'express';
import { requireWorkspace } from '../../common/guards/auth.guards';
import type { UploadsService } from './uploads.service';
import type { InitUploadBody, UrlsBody } from './uploads.validation';

export class UploadsController {
  constructor(private readonly service: UploadsService) {}

  init = async (req: Request, res: Response): Promise<void> => {
    const body = req.validated.body as InitUploadBody;
    res.status(201).json({ data: await this.service.init(requireWorkspace(req), body) });
  };

  listActive = async (req: Request, res: Response): Promise<void> => {
    const { projectId } = (req.validated.query ?? {}) as { projectId?: string };
    res.json({ data: await this.service.listActive(requireWorkspace(req), projectId) });
  };

  get = async (req: Request, res: Response): Promise<void> => {
    const { uploadId } = req.validated.params as { uploadId: string };
    res.json({ data: await this.service.get(requireWorkspace(req), uploadId) });
  };

  urls = async (req: Request, res: Response): Promise<void> => {
    const { uploadId } = req.validated.params as { uploadId: string };
    const { partNumbers } = req.validated.body as UrlsBody;
    res.json({ data: await this.service.createUrls(requireWorkspace(req), uploadId, partNumbers) });
  };

  complete = async (req: Request, res: Response): Promise<void> => {
    const { uploadId } = req.validated.params as { uploadId: string };
    res.json({ data: await this.service.complete(requireWorkspace(req), uploadId) });
  };

  abort = async (req: Request, res: Response): Promise<void> => {
    const { uploadId } = req.validated.params as { uploadId: string };
    await this.service.abort(requireWorkspace(req), uploadId);
    res.status(204).end();
  };
}
