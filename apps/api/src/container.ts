import type { RequestHandler } from 'express';
import type { Sequelize } from 'sequelize';
import type { WorkspaceRole } from '@clipo/shared-types';
import type { Env } from './config/env';
import { createAuthenticate, createWorkspaceGuard } from './common/guards/auth.guards';
import type { AllModels } from './database/models';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { SessionsRepository } from './modules/auth/sessions.repository';
import { TokenService } from './modules/auth/tokens';
import { UsersRepository } from './modules/users/users.repository';
import { WorkspacesController } from './modules/workspaces/workspaces.controller';
import { WorkspacesRepository } from './modules/workspaces/workspaces.repository';
import { WorkspacesService } from './modules/workspaces/workspaces.service';

export interface Services {
  authController: AuthController;
  workspacesController: WorkspacesController;
  authenticate: RequestHandler;
  workspaceGuard: (minimumRole: WorkspaceRole) => RequestHandler;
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

  const authService = new AuthService({ env, sequelize, users, workspaces, sessions, tokens });
  const workspacesService = new WorkspacesService(sequelize, workspaces);

  return {
    authController: new AuthController(authService, tokens, env),
    workspacesController: new WorkspacesController(workspacesService),
    authenticate: createAuthenticate(tokens, sessions),
    workspaceGuard: createWorkspaceGuard(workspaces),
  };
}
