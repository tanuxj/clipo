import type { Server } from 'node:http';
import { createApp } from './app';
import { getEnv, EnvValidationError } from './config/env';
import { getLogger } from './common/logger/logger';
import { initSentry, flushSentry, captureException } from './common/sentry';
import { connectRedis, closeRedis, getRedis } from './common/redis';
import { connectRabbit, closeRabbit, isRabbitConnected } from './common/queues/rabbitmq';
import { OutboxPublisher } from './common/events/outbox';
import { createRateLimiter } from './common/middleware/rate-limit';
import { closeSequelize, getSequelize } from './database/sequelize';
import { initModels } from './database/models';
import { buildServices } from './container';
import { HealthService } from './modules/health/health.service';

async function main(): Promise<void> {
  const env = getEnv();
  initSentry(env);
  const logger = getLogger();

  // Infrastructure. The API refuses to start if a hard dependency is missing.
  const sequelize = getSequelize();
  await sequelize.authenticate();
  const models = initModels(sequelize);
  await connectRedis();
  await connectRabbit();

  const services = buildServices(env, sequelize, models);

  const planSync = await services.syncPlans();
  if (!services.billingConfigured) {
    logger.warn('billing is not configured (no Dodo credentials): nobody can subscribe, so paid features stay locked');
  } else if (planSync.configured < 6) {
    logger.warn({ configured: planSync.configured }, 'some plan products are not configured; those plans cannot be purchased');
  }

  const health = new HealthService([
    // HEAD on a key that does not exist: 404 is fine (null), a thrown error means storage is unreachable.
    { name: 'storage', check: async () => void (await services.storage.getObjectMetadata('.healthcheck')) },
    { name: 'postgres', check: async () => void (await sequelize.query('SELECT 1')) },
    { name: 'redis', check: async () => void (await getRedis().ping()) },
    {
      name: 'rabbitmq',
      check: async () => {
        if (!isRabbitConnected()) throw new Error('not connected');
      },
    },
  ]);

  const app = createApp(env, {
    health,
    services,
    rateLimiter: createRateLimiter(
      { windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX, prefix: 'global' },
      getRedis(),
    ),
    // 10 credential attempts per minute per IP.
    authRateLimiter: createRateLimiter({ windowMs: 60_000, limit: 10, prefix: 'auth' }, getRedis()),
  });

  const outbox = new OutboxPublisher(sequelize, env.OUTBOX_POLL_INTERVAL_MS);
  if (env.OUTBOX_PUBLISHER_ENABLED) outbox.start();

  if (env.UPLOAD_CLEANUP_ENABLED) services.uploadCleanup.start(10 * 60_000);
  if (env.PROCESSING_RECONCILER_ENABLED) services.processing.startReconciler(60_000);
  if (env.PROCESSING_RECONCILER_ENABLED && env.RENDERING_ENABLED) services.clips.startReconciler(60_000);
  if (!env.INTERNAL_API_TOKEN) {
    logger.warn('INTERNAL_API_TOKEN is not set: workers cannot reach the API, so uploaded videos will wait in the queue');
  }

  const server: Server = app.listen(env.API_PORT, env.API_HOST, () => {
    logger.info({ port: env.API_PORT, host: env.API_HOST, env: env.NODE_ENV }, 'api listening');
  });
  // Keep-alive above typical proxy idle timeouts to avoid sporadic 502s behind Nginx/ALB.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');

    const force = setTimeout(() => {
      logger.error('graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    force.unref();

    try {
      await new Promise<void>((resolve) => server.close(() => resolve())); // stop accepting, drain in-flight
      await outbox.stop();
      await services.uploadCleanup.stop();
      await services.processing.stopReconciler();
      await services.clips.stopReconciler();
      await closeRabbit();
      await closeRedis();
      await closeSequelize();
      await flushSentry();
      logger.info('shutdown complete');
      process.exit(exitCode);
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled rejection');
    captureException(reason);
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception');
    captureException(err);
    void shutdown('uncaughtException', 1);
  });
}

main().catch((err) => {
  if (err instanceof EnvValidationError) {
    console.error(err.message);
  } else {
    console.error('Fatal startup error:', err);
  }
  process.exit(1);
});
