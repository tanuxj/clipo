import { Router, type RequestHandler } from 'express';
import type { WorkspaceRole } from '@clipo/shared-types';
import { validate } from '../../common/middleware/validate';
import { workspaceOnlyParams } from '../uploads/uploads.validation';
import type { ProjectsController } from './projects.controller';
import { createProjectBody, listProjectsQuery, projectParams, updateProjectBody } from './projects.validation';

/** Mounted at /workspaces/:workspaceId/projects. */
export function createProjectsRouter(deps: {
  controller: ProjectsController;
  guard: (minimumRole: WorkspaceRole) => RequestHandler;
}): Router {
  const { controller: c, guard } = deps;
  const router = Router({ mergeParams: true });

  router.get('/', validate({ params: workspaceOnlyParams, query: listProjectsQuery }), guard('VIEWER'), c.list);
  router.post('/', validate({ params: workspaceOnlyParams, body: createProjectBody }), guard('EDITOR'), c.create);
  router.get('/:projectId', validate({ params: projectParams }), guard('VIEWER'), c.get);
  router.patch('/:projectId', validate({ params: projectParams, body: updateProjectBody }), guard('EDITOR'), c.update);
  router.delete('/:projectId', validate({ params: projectParams }), guard('ADMIN'), c.delete);

  return router;
}
