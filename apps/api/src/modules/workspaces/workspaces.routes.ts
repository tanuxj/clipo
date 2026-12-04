import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import { validate } from '../../common/middleware/validate';
import type { WorkspacesController } from './workspaces.controller';
import {
  changeRoleBody,
  createWorkspaceBody,
  memberParams,
  renameWorkspaceBody,
  workspaceParams,
} from './workspaces.validation';

export function createWorkspacesRouter(deps: {
  controller: WorkspacesController;
  authenticate: RequestHandler;
  guard: (minimumRole: WorkspaceRole) => RequestHandler;
  /** Feature routers mounted under /:workspaceId (each performs its own validation and role guard). */
  nested?: { projects: Router; videos: Router; uploads: Router; billing: Router; clips: Router };
}): Router {
  const { controller: c, authenticate, guard, nested } = deps;
  const router = Router();

  router.use(authenticate);

  router.get('/', c.list);
  router.post('/', validate({ body: createWorkspaceBody }), c.create);

  router.get('/:workspaceId', validate({ params: workspaceParams }), guard('VIEWER'), c.get);
  router.patch(
    '/:workspaceId',
    validate({ params: workspaceParams, body: renameWorkspaceBody }),
    guard('ADMIN'),
    c.rename,
  );

  router.get(
    '/:workspaceId/members',
    validate({ params: workspaceParams }),
    guard('VIEWER'),
    c.listMembers,
  );
  router.patch(
    '/:workspaceId/members/:userId',
    validate({ params: memberParams, body: changeRoleBody }),
    guard('ADMIN'),
    c.changeMemberRole,
  );
  // Any member may leave; removing others is rank-checked in the service.
  router.delete(
    '/:workspaceId/members/:userId',
    validate({ params: memberParams }),
    guard('VIEWER'),
    c.removeMember,
  );

  if (nested) {
    router.use('/:workspaceId/projects', nested.projects);
    router.use('/:workspaceId/videos', nested.videos);
    router.use('/:workspaceId/clips', nested.clips);
    router.use('/:workspaceId/uploads', nested.uploads);
    router.use('/:workspaceId/billing', nested.billing);
  }

  return router;
}
