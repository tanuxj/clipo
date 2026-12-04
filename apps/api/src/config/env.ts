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

  /** HMAC key for access tokens. >= 32 chars; generate with `openssl rand -base64 48`. */
  ACCESS_TOKEN_SECRET: z.string().min(32, 'must be at least 32 characters'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  COOKIE_DOMAIN: z.string().optional().default(''),
  /** Defaults to true in production, false elsewhere. */
  COOKIE_SECURE: booleanString.optional(),

  /** S3-compatible object storage: Cloudflare R2 in production, a local S3 store in dev/tests. */
  R2_ENDPOINT: url(['http', 'https']),
  /** Endpoint embedded in presigned URLs when browsers reach storage differently than the API does. */
  R2_PUBLIC_ENDPOINT: z.string().optional().default(''),
  R2_REGION: z.string().default('auto'),
  R2_BUCKET: z.string().min(3),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  /** true for MinIO-style stores; R2 uses virtual-hosted style. */
  R2_FORCE_PATH_STYLE: booleanString.default(false),
  R2_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),

  UPLOAD_MAX_BYTES: z.coerce.number().int().min(1).default(5 * 1024 ** 3),
  /** Files above this size use multipart upload. */
  UPLOAD_MULTIPART_THRESHOLD_BYTES: z.coerce.number().int().min(1).default(100 * 1024 ** 2),
  /** S3 requires >= 5 MiB per part (except the last). */
  UPLOAD_PART_SIZE_BYTES: z.coerce.number().int().min(5 * 1024 ** 2).default(16 * 1024 ** 2),
  UPLOAD_MAX_ACTIVE_PER_WORKSPACE: z.coerce.number().int().min(1).default(5),
  UPLOAD_SESSION_TTL_HOURS: z.coerce.number().int().min(1).default(24),
  UPLOAD_CLEANUP_ENABLED: booleanString.default(true),

  /**
   * Dodo Payments is the only payment provider. All optional so the app can run without billing
   * (paid features then stay locked); setting the API key requires the webhook secret.
   */
  DODO_API_KEY: z.string().optional().default(''),
  DODO_WEBHOOK_SECRET: z.string().optional().default(''),
  DODO_ENVIRONMENT: z.enum(['test_mode', 'live_mode']).default('test_mode'),
  /** Dodo product ids for each plan and interval; synced into plan_prices at startup. */
  DODO_PRODUCT_BASIC_MONTHLY: z.string().optional().default(''),
  DODO_PRODUCT_BASIC_YEARLY: z.string().optional().default(''),
  DODO_PRODUCT_PRO_MONTHLY: z.string().optional().default(''),
  DODO_PRODUCT_PRO_YEARLY: z.string().optional().default(''),
  DODO_PRODUCT_AGENCY_MONTHLY: z.string().optional().default(''),
  DODO_PRODUCT_AGENCY_YEARLY: z.string().optional().default(''),
  /** `fake` swaps the Dodo HTTP API for an in-memory stand-in (webhook verification stays real). Never in production. */
  PAYMENTS_MODE: z.enum(['live', 'fake']).default('live'),

  /**
   * Processing pipeline. Workers (apps/ai-service) call the API's /internal routes with this bearer token; it
   * is separate from user sessions. Unset = internal routes are not mounted, so jobs stay queued until it is set.
   */
  INTERNAL_API_TOKEN: z.string().optional().default(''),
  PROCESSING_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  /** A PROCESSING job with no heartbeat for this long is treated as a crashed worker and retried. */
  WORKER_STALL_SECONDS: z.coerce.number().int().min(30).default(300),
  /** Longer videos are rejected after probing. */
  MAX_VIDEO_DURATION_SECONDS: z.coerce.number().int().min(60).default(4 * 3600),
  /** Audio is cut into chunks of at most this many seconds (spec section 7, stage 3). */
  AUDIO_CHUNK_SECONDS: z.coerce.number().int().min(60).max(3600).default(1200),
  PROCESSING_RECONCILER_ENABLED: booleanString.default(true),
  /**
   * Adds the transcription stage after audio extraction. Needs a running transcription worker with an ElevenLabs key
   * (the key lives on the worker, never here). When off, videos are READY after audio extraction.
   */
  TRANSCRIPTION_ENABLED: booleanString.default(false),
  /** Extra audio on each side of an internal chunk boundary so a word cut by a boundary is complete in a neighbour. */
  AUDIO_CHUNK_OVERLAP_SECONDS: z.coerce.number().min(0).max(30).default(4),
  /**
   * Adds the scene stage: scene cuts, representative frames kept in storage, face candidates and quality metrics.
   * Needs a running scenes worker; no external service or key (it is local OpenCV). When off, the stage never exists.
   */
  SCENES_ENABLED: booleanString.default(false),
  /** Upper bound on stored frames per video. */
  SCENES_MAX_FRAMES: z.coerce.number().int().min(1).max(500).default(120),
  /** Scenes longer than this also get extra sample frames. */
  SCENES_SAMPLE_EVERY_SECONDS: z.coerce.number().min(2).max(600).default(15),
  /** PySceneDetect ContentDetector threshold; higher finds fewer cuts. */
  SCENES_THRESHOLD: z.coerce.number().min(5).max(80).default(27),
  SCENES_MIN_SCENE_SECONDS: z.coerce.number().min(0.2).max(30).default(1.5),
  SCENES_FRAME_MAX_WIDTH: z.coerce.number().int().min(160).max(3840).default(1280),
  /**
   * Adds the visual-analysis stage: a vision model looks at a small, spread-out subset of frames. Needs SCENES_ENABLED and a
   * visual worker with a model key (the key lives on the worker, never here).
   */
  VISUAL_ANALYSIS_ENABLED: booleanString.default(false),
  VISUAL_MAX_FRAMES: z.coerce.number().int().min(1).max(60).default(12),
  /**
   * Adds the highlight stage: a language model reads the transcript (and the visual analysis, if it ran) and proposes moments; the
   * server validates and scores them. Needs TRANSCRIPTION_ENABLED and a highlights worker with a model key (worker-only).
   */
  HIGHLIGHTS_ENABLED: booleanString.default(false),
  /** Clip rendering (phase 9): lets people create clips and queues renders for a rendering worker. */
  RENDERING_ENABLED: booleanString.default(false),
  CLIP_MIN_SECONDS: z.coerce.number().min(1).max(60).default(3),
  CLIP_MAX_SECONDS: z.coerce.number().min(10).max(600).default(180),
  /** Renders a workspace may have queued or running at once. */
  RENDER_MAX_CONCURRENT_PER_WORKSPACE: z.coerce.number().int().min(1).max(50).default(3),
  /** Requested clip length range, seconds. */
  HIGHLIGHT_MIN_SECONDS: z.coerce.number().min(5).max(300).default(20),
  HIGHLIGHT_MAX_SECONDS: z.coerce.number().min(10).max(600).default(90),
  HIGHLIGHT_MAX_CANDIDATES: z.coerce.number().int().min(1).max(50).default(10),
  /** The transcript goes to the model in windows of about this length, overlapping by HIGHLIGHT_WINDOW_OVERLAP_SECONDS. */
  HIGHLIGHT_WINDOW_SECONDS: z.coerce.number().min(120).max(3600).default(480),
  HIGHLIGHT_WINDOW_OVERLAP_SECONDS: z.coerce.number().min(0).max(300).default(90),

  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),

  SENTRY_DSN: z.string().optional().default(''),
  SENTRY_ENVIRONMENT: z.string().optional(),
  RELEASE: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

/** Effective cookie `Secure` flag. */
export const cookieSecure = (env: Env): boolean => env.COOKIE_SECURE ?? env.NODE_ENV === 'production';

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

  if (env.DODO_API_KEY && !env.DODO_WEBHOOK_SECRET) {
    throw new EnvValidationError(['DODO_WEBHOOK_SECRET: required when DODO_API_KEY is set']);
  }
  if (env.PAYMENTS_MODE === 'fake' && !env.DODO_WEBHOOK_SECRET) {
    throw new EnvValidationError(['DODO_WEBHOOK_SECRET: required when PAYMENTS_MODE=fake (webhooks are still verified)']);
  }
  if (env.VISUAL_ANALYSIS_ENABLED && !env.SCENES_ENABLED) {
    throw new EnvValidationError(['VISUAL_ANALYSIS_ENABLED: needs SCENES_ENABLED=true (it analyses the frames scene detection selects)']);
  }
  if (env.HIGHLIGHTS_ENABLED && !env.TRANSCRIPTION_ENABLED) {
    throw new EnvValidationError(['HIGHLIGHTS_ENABLED: needs TRANSCRIPTION_ENABLED=true (highlights are found in what was said)']);
  }
  if (env.CLIP_MIN_SECONDS >= env.CLIP_MAX_SECONDS) {
    throw new EnvValidationError(['CLIP_MIN_SECONDS: must be below CLIP_MAX_SECONDS']);
  }
  if (env.HIGHLIGHT_MIN_SECONDS >= env.HIGHLIGHT_MAX_SECONDS) {
    throw new EnvValidationError(['HIGHLIGHT_MIN_SECONDS: must be below HIGHLIGHT_MAX_SECONDS']);
  }
  if (env.HIGHLIGHT_WINDOW_OVERLAP_SECONDS >= env.HIGHLIGHT_WINDOW_SECONDS / 2) {
    throw new EnvValidationError(['HIGHLIGHT_WINDOW_OVERLAP_SECONDS: must be under half of HIGHLIGHT_WINDOW_SECONDS']);
  }
  if (env.PAYMENTS_MODE === 'fake' && env.NODE_ENV === 'production') {
    throw new EnvValidationError(['PAYMENTS_MODE=fake is not allowed in production']);
  }

  if (env.NODE_ENV === 'production') {
    const problems: string[] = [];
    if (env.CORS_ORIGINS.includes('*')) problems.push('CORS_ORIGINS must not contain "*" in production');
    // Plain http is tolerated only for localhost (running the production image locally).
    const host = new URL(env.APP_URL).hostname;
    if (!env.APP_URL.startsWith('https://') && !['localhost', '127.0.0.1'].includes(host)) {
      problems.push('APP_URL must use https in production');
    }
    // Storage over plain http is only acceptable on a private network: localhost or a single-label
    // Docker/Kubernetes service name such as "s3". Any real domain (R2 included) must use https.
    const isPrivateHost = (h: string) => h === 'localhost' || h === '127.0.0.1' || !h.includes('.');
    const insecureStorage = [env.R2_ENDPOINT, env.R2_PUBLIC_ENDPOINT].filter(Boolean).filter((u) => {
      const parsed = new URL(u);
      return parsed.protocol !== 'https:' && !isPrivateHost(parsed.hostname);
    });
    if (insecureStorage.length) problems.push('R2_ENDPOINT / R2_PUBLIC_ENDPOINT must use https in production');
    if (env.COOKIE_SECURE === false) problems.push('COOKIE_SECURE must not be false in production');
    if (/change-me|dev-only/i.test(env.ACCESS_TOKEN_SECRET)) {
      problems.push('ACCESS_TOKEN_SECRET still contains a placeholder value');
    }
    if (env.INTERNAL_API_TOKEN && (env.INTERNAL_API_TOKEN.length < 32 || /change-me|dev-only/i.test(env.INTERNAL_API_TOKEN))) {
      problems.push('INTERNAL_API_TOKEN must be at least 32 characters and not a placeholder');
    }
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
