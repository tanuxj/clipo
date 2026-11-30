import { Router } from 'express';
import type { HealthService } from './health.service';

export function createHealthRouter(service: HealthService): Router {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.json(service.live());
  });

  router.get('/ready', async (_req, res) => {
    const report = await service.ready();
    res.status(report.status === 'ok' ? 200 : 503).json(report);
  });

  return router;
}
