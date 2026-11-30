import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Environment validation. Fails fast with a readable list of every problem.
 *
 * Only variables used by implemented features are validated here. Variables for
 * later milestones (R2, Dodo, Deepgram, ...) live in .env.example and get added to
 * this schema in the milestone that starts using them.
 */

const booleanString = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true');

const csv = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const url = (protocols: string[]) =>
  z.string().refine(
    (v) => {
      try {
        return protocols.includes(new URL(v).protocol.replace(':', ''));
      } catch {
        return false;
      }
    },
    { message: `must be a valid URL (${protocols.join(' | ')})` },
  );

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SERVICE_NAME: z.string().default('clipo-api'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  APP_URL: url(['http', 'https']),
  CORS_ORIGINS: csv.default(['http://localhost:3000']),
  /** Express "trust proxy" - number of proxy hops. Nginx in front => 1. */
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),

  DATABASE_URL: url(['postgres', 'postgresql']),
  DB_POOL_MAX: z.coerce.number().int().min(1).default(10),
  DB_POOL_MIN: z.coerce.number().int().min(0).default(0),
  DB_SSL: booleanString.default(false),
  DB_LOGGING: booleanString.default(false),

  REDIS_URL: url(['redis', 'rediss']),
  RABBITMQ_URL: url(['amqp', 'amqps']),

  OUTBOX_PUBLISHER_ENABLED: booleanString.default(true),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),

  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),

  SENTRY_DSN: z.string().optional().default(''),
  SENTRY_ENVIRONMENT: z.string().optional(),
  RELEASE: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'EnvValidationError';
  }
}

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  const env = result.data;

  if (env.NODE_ENV === 'production') {
    const problems: string[] = [];
    if (env.CORS_ORIGINS.includes('*')) problems.push('CORS_ORIGINS must not contain "*" in production');
    if (!env.APP_URL.startsWith('https://')) problems.push('APP_URL must use https in production');
    if (problems.length) throw new EnvValidationError(problems);
  }
  return env;
}

let cached: Env | undefined;

/** Loads the repo-root .env (never overriding real env vars) and validates once. */
export function getEnv(): Env {
  if (!cached) {
    if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test') {
      // src/config -> apps/api/src/config ; repo root is four levels up (same for dist/config).
      dotenv.config({ path: path.resolve(__dirname, '../../../../.env'), quiet: true });
    }
    cached = parseEnv(process.env);
  }
  return cached;
}

/** Test helper. */
export function resetEnvCache(): void {
  cached = undefined;
}
