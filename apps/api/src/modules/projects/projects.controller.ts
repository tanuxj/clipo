import type { Request, Response } from 'express';
import { requireWorkspace } from '../../common/guards/auth.guards';
import type { ProjectsService } from './projects.service';
import type { CreateProjectBody, ListProjectsQuery, UpdateProjectBody } from './projects.validation';

export class ProjectsController {
  constructor(private readonly service: ProjectsService) {}

  create = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json({ data: await this.service.create(requireWorkspace(req), req.validated.body as CreateProjectBody) });
  };

  list = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.list(requireWorkspace(req), req.validated.query as ListProjectsQuery) });
  };

  get = async (req: Request, res: Response): Promise<void> => {
    const { projectId } = req.validated.params as { projectId: string };
    res.json({ data: await this.service.get(requireWorkspace(req), projectId) });
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const { projectId } = req.validated.params as { projectId: string };
    res.json({ data: await this.service.update(requireWorkspace(req), projectId, req.validated.body as UpdateProjectBody) });
  };

  delete = async (req: Request, res: Response): Promise<void> => {
    const { projectId } = req.validated.params as { projectId: string };
    await this.service.delete(requireWorkspace(req), projectId);
    res.status(204).end();
  };
}
