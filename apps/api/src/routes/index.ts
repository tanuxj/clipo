import { Router } from 'express';

/**
 * Versioned API router. Each milestone mounts its module router here, e.g.
 *   router.use('/auth', createAuthRouter(...));
 */
export function createApiRouter(): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json({ data: { name: 'clipo-api', version: 'v1' } });
  });

  return router;
}
