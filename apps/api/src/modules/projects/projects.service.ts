import type { Page, ProjectDto } from '@clipo/shared-types';
import { NotFoundError, ServiceUnavailableError } from '../../common/errors';
import { projectPrefix } from '../../integrations/storage/storage.keys';
import { StorageError, type StorageProvider } from '../../integrations/storage/storage.types';
import type { UploadLifecycle } from '../uploads/upload-lifecycle';
import type { EntitlementsService } from '../billing/entitlements.service';
import type { VideosRepository } from '../videos/videos.repository';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import type { ProjectsRepository } from './projects.repository';
import type { CreateProjectBody, ListProjectsQuery, UpdateProjectBody } from './projects.validation';

export class ProjectsService {
  constructor(
    private readonly projects: ProjectsRepository,
    private readonly videos: VideosRepository,
    private readonly storage: StorageProvider,
    private readonly lifecycle: UploadLifecycle,
    private readonly entitlements: EntitlementsService,
  ) {}

  /** Needs an active plan and room under its project limit (no free tier). */
  async create(ctx: WorkspaceContext, input: CreateProjectBody): Promise<ProjectDto> {
    await this.entitlements.assertCanCreateProject(ctx.workspaceId);
    return this.projects.create({
      workspaceId: ctx.workspaceId,
      name: input.name,
      description: input.description,
      createdBy: ctx.userId,
    });
  }

  list(ctx: WorkspaceContext, query: ListProjectsQuery): Promise<Page<ProjectDto>> {
    return this.projects.list(ctx.workspaceId, query);
  }

  async get(ctx: WorkspaceContext, projectId: string): Promise<ProjectDto> {
    const project = await this.projects.findById(ctx.workspaceId, projectId);
    if (!project) throw new NotFoundError('Project not found');
    return project;
  }

  async update(ctx: WorkspaceContext, projectId: string, patch: UpdateProjectBody): Promise<ProjectDto> {
    const updated = await this.projects.update(ctx.workspaceId, projectId, patch);
    if (!updated) throw new NotFoundError('Project not found');
    return this.get(ctx, projectId);
  }

  /**
   * Deletes a project together with everything stored for it. Storage is cleaned first and the
   * database last, so a storage outage fails the request instead of orphaning (or hiding) files.
   */
  async delete(ctx: WorkspaceContext, projectId: string): Promise<void> {
    if (!(await this.projects.findById(ctx.workspaceId, projectId))) throw new NotFoundError('Project not found');

    try {
      for (const upload of await this.videos.listOpenMultipartForProject(ctx.workspaceId, projectId)) {
        await this.lifecycle.cancel(upload, 'Project deleted');
      }
      const keys = await this.storage.listObjects(projectPrefix(ctx.workspaceId, projectId));
      await this.storage.deleteObjects(keys);
    } catch (err) {
      throw err instanceof StorageError ? new ServiceUnavailableError('Storage is temporarily unavailable. Try again.', err) : err;
    }
    await this.projects.delete(ctx.workspaceId, projectId);
  }
}
