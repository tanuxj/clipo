import type { Request, Response } from 'express';
import { requireAuth, requireWorkspace } from '../../common/guards/auth.guards';
import type { WorkspacesService } from './workspaces.service';
import type { ChangeRoleBody, CreateWorkspaceBody } from './workspaces.validation';

export class WorkspacesController {
  constructor(private readonly service: WorkspacesService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.list(requireAuth(req).userId) });
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const { name } = req.validated.body as CreateWorkspaceBody;
    res.status(201).json({ data: await this.service.create(requireAuth(req).userId, name) });
  };

  get = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.get(requireWorkspace(req)) });
  };

  rename = async (req: Request, res: Response): Promise<void> => {
    const { name } = req.validated.body as CreateWorkspaceBody;
    res.json({ data: await this.service.rename(requireWorkspace(req), name) });
  };

  listMembers = async (req: Request, res: Response): Promise<void> => {
    res.json({ data: await this.service.listMembers(requireWorkspace(req)) });
  };

  changeMemberRole = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.validated.params as { userId: string };
    const { role } = req.validated.body as ChangeRoleBody;
    res.json({ data: await this.service.changeMemberRole(requireWorkspace(req), userId, role) });
  };

  removeMember = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.validated.params as { userId: string };
    await this.service.removeMember(requireWorkspace(req), userId);
    res.status(204).end();
  };
}
