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
});
