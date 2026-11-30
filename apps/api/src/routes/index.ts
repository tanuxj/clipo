import { Router, type RequestHandler } from 'express';
import type { Services } from '../container';
import { createAuthRouter } from '../modules/auth/auth.routes';
import { createWorkspacesRouter } from '../modules/workspaces/workspaces.routes';

/**
 * Versioned API router. Each milestone mounts its module router here.
 * `services` is optional so the app (health probes, error handling) can be tested without a database.
 */
export function createApiRouter(
  services?: Services,
  options: { authLimiter?: RequestHandler } = {},
): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json({ data: { name: 'clipo-api', version: 'v1' } });
  });

  if (services) {
    router.use('/billing', services.publicBilling);
    router.use(
      '/auth',
      createAuthRouter({
        controller: services.authController,
        authenticate: services.authenticate,
        limiter: options.authLimiter,
      }),
    );
    router.use(
      '/workspaces',
      createWorkspacesRouter({
        controller: services.workspacesController,
        authenticate: services.authenticate,
        guard: services.workspaceGuard,
        nested: services.nested,
      }),
    );
  }

  return router;
}
