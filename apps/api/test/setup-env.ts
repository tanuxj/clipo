import path from 'node:path';
import dotenv from 'dotenv';

// Pick up the developer's root .env only to learn their Postgres port/credentials
// (e.g. when 5432 is reserved). Real services are never touched except the dedicated test DB.
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true });

const user = process.env.POSTGRES_USER ?? 'clipo';
const password = process.env.POSTGRES_PASSWORD ?? 'clipo';
const port = process.env.POSTGRES_PORT ?? '5432';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? `postgres://${user}:${password}@localhost:${port}/clipo_test`;

export const TEST_WEBHOOK_SECRET = `whsec_${Buffer.from('clipo-test-webhook-secret-0123456789').toString('base64')}`;

Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: 'redis://localhost:6379',
  RABBITMQ_URL: 'amqp://clipo:clipo@localhost:5672',
  APP_URL: 'http://localhost:3000',
  CORS_ORIGINS: 'http://localhost:3000',
  ACCESS_TOKEN_SECRET: 'test-only-access-token-secret-0123456789abcdef',
  COOKIE_SECURE: 'false',
  INTERNAL_API_TOKEN: 'test-internal-token-0123456789abcdef-test',
  // Payments: in-memory Dodo API, but webhook signatures are verified for real with this secret.
  PAYMENTS_MODE: 'fake',
  DODO_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  // Real S3-compatible store from docker-compose, with a dedicated bucket.
  R2_ENDPOINT: process.env.TEST_S3_ENDPOINT ?? `http://localhost:${process.env.S3_PORT ?? '9000'}`,
  R2_PUBLIC_ENDPOINT: '',
  R2_REGION: 'us-east-1',
  R2_BUCKET: 'clipo-test',
  R2_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY ?? 'clipo',
  R2_SECRET_ACCESS_KEY: process.env.S3_SECRET_KEY ?? 'clipo-s3-secret',
  R2_FORCE_PATH_STYLE: 'true',
  // Small thresholds so tests exercise multipart with ~12 MB buffers.
  UPLOAD_MULTIPART_THRESHOLD_BYTES: String(6 * 1024 * 1024),
  UPLOAD_PART_SIZE_BYTES: String(5 * 1024 * 1024),
  UPLOAD_MAX_BYTES: String(50 * 1024 * 1024),
  UPLOAD_MAX_ACTIVE_PER_WORKSPACE: '5',
});
