/* Migration CLI: `up` | `down` | `status`. Controlled by deploys (spec §17) - the API never auto-migrates. */
import { randomBytes } from 'node:crypto';
import type { QueryInterface } from 'sequelize';
import { SequelizeStorage, Umzug } from 'umzug';
import { getEnv } from '../config/env';
import { closeSequelize, getSequelize } from './sequelize';

// Arbitrary constant; serialises concurrent migrators (e.g. two containers booting together).
const MIGRATION_LOCK_ID = 7_420_001;

type MigrationModule = {
  up: (qi: QueryInterface) => Promise<void>;
  down: (qi: QueryInterface) => Promise<void>;
};

/**
 * Migrations only need the database. The shared config schema also requires settings for
 * Redis, RabbitMQ, storage and auth, which a release job or CI step may not have. Real values
 * always win (`??=`); these inert placeholders only satisfy validation for settings this
 * process never reads. The `.invalid` TLD can never resolve, so nothing can connect by accident.
 */
function fillUnusedSettings(): void {
  const placeholders: Record<string, string> = {
    APP_URL: 'https://migrate.invalid',
    REDIS_URL: 'redis://migrate.invalid:6379',
    RABBITMQ_URL: 'amqp://migrate.invalid:5672',
    ACCESS_TOKEN_SECRET: randomBytes(36).toString('base64url'),
    R2_ENDPOINT: 'https://migrate.invalid',
    R2_BUCKET: 'migrate-unused',
    R2_ACCESS_KEY_ID: 'migrate-unused',
    R2_SECRET_ACCESS_KEY: 'migrate-unused',
  };
  for (const [key, value] of Object.entries(placeholders)) process.env[key] ??= value;
}

export function createUmzug(options: { silent?: boolean } = {}) {
  const sequelize = getSequelize();
  return new Umzug<QueryInterface>({
    migrations: {
      glob: ['migrations/*.{ts,js}', { cwd: __dirname, ignore: ['**/*.d.ts'] }],
      resolve: ({ name, path: filePath, context }) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const mod = require(filePath as string) as MigrationModule;
        // Strip the extension so dev (tsx, *.ts) and prod (dist, *.js) record identical names.
        return {
          name: name.replace(/\.(ts|js)$/, ''),
          up: async () => mod.up(context),
          down: async () => mod.down(context),
        };
      },
    },
    context: sequelize.getQueryInterface(),
    storage: new SequelizeStorage({ sequelize, tableName: 'sequelize_meta' }),
    logger: options.silent ? undefined : console,
  });
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'status';
  fillUnusedSettings();
  getEnv(); // validate early with a readable error
  const sequelize = getSequelize();
  await sequelize.authenticate();

  // Session-level advisory lock requires the same connection; use a dedicated one.
  const lockConn = await sequelize.connectionManager.getConnection({ type: 'write' });
  try {
    await (lockConn as { query: (q: string, v?: unknown[]) => Promise<unknown> }).query(
      'SELECT pg_advisory_lock($1)',
      [MIGRATION_LOCK_ID],
    );
    const umzug = createUmzug();

    switch (command) {
      case 'up': {
        const done = await umzug.up();
        console.log(`Applied ${done.length} migration(s)${done.length ? `: ${done.map((m) => m.name).join(', ')}` : ''}`);
        break;
      }
      case 'down': {
        const done = await umzug.down(); // one step back by default
        console.log(`Reverted ${done.length} migration(s)${done.length ? `: ${done.map((m) => m.name).join(', ')}` : ''}`);
        break;
      }
      case 'status': {
        const executed = await umzug.executed();
        const pending = await umzug.pending();
        console.log(`Executed (${executed.length}):`, executed.map((m) => m.name));
        console.log(`Pending  (${pending.length}):`, pending.map((m) => m.name));
        break;
      }
      default:
        throw new Error(`Unknown command "${command}". Use up | down | status.`);
    }
  } finally {
    await (lockConn as { query: (q: string, v?: unknown[]) => Promise<unknown> }).query(
      'SELECT pg_advisory_unlock($1)',
      [MIGRATION_LOCK_ID],
    );
    sequelize.connectionManager.releaseConnection(lockConn);
    await closeSequelize();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
