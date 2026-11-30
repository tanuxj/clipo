import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import type { Env } from './config/env';
import { getLogger } from './common/logger/logger';
import { errorHandler, notFoundHandler } from './common/middleware/error-handler';
import { requestId } from './common/middleware/request-id';
import { createHealthRouter } from './modules/health/health.routes';
import type { HealthService } from './modules/health/health.service';
import { createApiRouter } from './routes';

export interface AppDependencies {
  health: HealthService;
  /** Optional global rate limiter (Redis-backed in production). */
  rateLimiter?: RequestHandler;
}

/**
 * Builds the Express app without opening any connections, so it is trivially
 * testable. server.ts wires the real dependencies.
 */
export function createApp(env: Env, deps: AppDependencies): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestId);
  app.use(
    pinoHttp({
      logger: getLogger(),
      genReqId: (req) => (req as express.Request).requestId,
      customLogLevel: (_req, res, err) =>
        err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      // Health probes are noisy; keep them out of the access log.
      autoLogging: { ignore: (req) => (req.url ?? '').startsWith('/health') },
      serializers: {
        req: (req) => ({ id: req.id as string, method: req.method, url: req.url?.split('?')[0] }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    }),
  );

  // Probes are mounted before CORS / rate limiting so orchestrators always get an answer.
  app.use('/health', createHealthRouter(deps.health));

  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'Idempotency-Key'],
      exposedHeaders: ['X-Request-Id'],
      maxAge: 600,
    }),
  );
  app.use(compression());
  // Uploads go straight to R2 via presigned URLs, so API bodies stay small.
  // (Webhook routes added later need express.raw() mounted BEFORE this.)
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  if (deps.rateLimiter) app.use('/api', deps.rateLimiter);
  app.use('/api/v1', createApiRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
