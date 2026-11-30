import type { RequestHandler, Router } from 'express';
import type { Sequelize } from 'sequelize';
import type { WorkspaceRole } from '@clipo/shared-types';
import type { Env } from './config/env';
import { createAuthenticate, createWorkspaceGuard } from './common/guards/auth.guards';
import type { AllModels } from './database/models';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { SessionsRepository } from './modules/auth/sessions.repository';
import { TokenService } from './modules/auth/tokens';
import { S3StorageProvider } from './integrations/storage/s3.storage';
import type { StorageProvider } from './integrations/storage/storage.types';
import { ProjectsController } from './modules/projects/projects.controller';
import { ProjectsRepository } from './modules/projects/projects.repository';
import { createProjectsRouter } from './modules/projects/projects.routes';
import { ProjectsService } from './modules/projects/projects.service';
import { UploadCleanupService } from './modules/uploads/upload-cleanup.service';
import { UploadLifecycle } from './modules/uploads/upload-lifecycle';
import { UploadsController } from './modules/uploads/uploads.controller';
import { createUploadsRouter } from './modules/uploads/uploads.routes';
import { UploadsService } from './modules/uploads/uploads.service';
import { VideosController } from './modules/videos/videos.controller';
import { VideosRepository } from './modules/videos/videos.repository';
import { createVideosRouter } from './modules/videos/videos.routes';
import { VideosService } from './modules/videos/videos.service';
import { UsersRepository } from './modules/users/users.repository';
import { WorkspacesController } from './modules/workspaces/workspaces.controller';
import { WorkspacesRepository } from './modules/workspaces/workspaces.repository';
import { WorkspacesService } from './modules/workspaces/workspaces.service';

export interface Services {
  authController: AuthController;
  workspacesController: WorkspacesController;
  authenticate: RequestHandler;
  workspaceGuard: (minimumRole: WorkspaceRole) => RequestHandler;
  storage: StorageProvider;
  /** Routers nested under /workspaces/:workspaceId. */
  nested: { projects: Router; videos: Router; uploads: Router };
  uploadCleanup: UploadCleanupService;
}

/**
 * Composition root: the only place concrete repositories, services and
 * controllers are wired together. Tests build the same graph against a test DB.
 */
export function buildServices(
  env: Env,
  sequelize: Sequelize,
  models: AllModels,
): Services {
  const tokens = new TokenService(env);
  const users = new UsersRepository(models.User);
  const workspaces = new WorkspacesRepository(models);
  const sessions = new SessionsRepository(models.Session, sequelize);

  const storage: StorageProvider = new S3StorageProvider(env);
  const projectsRepo = new ProjectsRepository(models.Project, sequelize);
  const videosRepo = new VideosRepository(models, sequelize);
  const lifecycle = new UploadLifecycle(videosRepo, storage);
  const workspaceGuard = createWorkspaceGuard(workspaces);

  const projectsService = new ProjectsService(projectsRepo, videosRepo, storage, lifecycle);
  const videosService = new VideosService(videosRepo, storage, lifecycle, env.R2_SIGNED_URL_TTL_SECONDS);
  const uploadsService = new UploadsService({
    env,
    sequelize,
    videos: videosRepo,
    projects: projectsRepo,
    storage,
    lifecycle,
  });

  const authService = new AuthService({ env, sequelize, users, workspaces, sessions, tokens });
  const workspacesService = new WorkspacesService(sequelize, workspaces);

  return {
    authController: new AuthController(authService, tokens, env),
    workspacesController: new WorkspacesController(workspacesService),
    authenticate: createAuthenticate(tokens, sessions),
    workspaceGuard,
    storage,
    nested: {
      projects: createProjectsRouter({ controller: new ProjectsController(projectsService), guard: workspaceGuard }),
      videos: createVideosRouter({ controller: new VideosController(videosService), guard: workspaceGuard }),
      uploads: createUploadsRouter({ controller: new UploadsController(uploadsService), guard: workspaceGuard }),
    },
    uploadCleanup: new UploadCleanupService(videosRepo, lifecycle),
  };
}
