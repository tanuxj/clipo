import { Client } from 'pg';
import { TEST_DATABASE_URL } from './setup-env';

/**
 * Creates the dedicated test database if needed and applies all migrations, so
 * integration tests run against the real schema (never mocks).
 * Requires Postgres: `pnpm infra:up`.
 */
export default async function globalSetup(): Promise<void> {
  const target = new URL(TEST_DATABASE_URL);
  const dbName = target.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(dbName) || !dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against database "${dbName}": name must end with _test`);
  }

  const adminUrl = new URL(TEST_DATABASE_URL);
  adminUrl.pathname = '/postgres';
  const admin = new Client({ connectionString: adminUrl.toString(), connectionTimeoutMillis: 5000 });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(`Cannot reach Postgres at ${target.host} for integration tests. Run "pnpm infra:up" first.`, {
      cause: err,
    });
  }
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.end();
  }

  // Object storage: the test bucket on the real S3-compatible store.
  const { parseEnv } = await import('../src/config/env');
  const { createS3Client } = await import('../src/integrations/storage/s3.storage');
  const { ensureBucket } = await import('../src/integrations/storage/bucket-setup');
  const env = parseEnv(process.env);
  try {
    await ensureBucket(createS3Client(env), env.R2_BUCKET);
  } catch (err) {
    throw new Error(
      `Cannot reach object storage at ${env.R2_ENDPOINT} for integration tests. Run "pnpm infra:up" first.`,
      { cause: err },
    );
  }

  const { createUmzug } = await import('../src/database/migrate');
  const { closeSequelize } = await import('../src/database/sequelize');
  await createUmzug({ silent: true }).up();
  await closeSequelize();
}
