import { Sequelize } from 'sequelize';
import type { Env } from '../config/env';
import { getEnv } from '../config/env';
import { getLogger } from '../common/logger/logger';

let instance: Sequelize | undefined;

export function createSequelize(env: Env): Sequelize {
  const logger = getLogger().child({ component: 'sequelize' });
  return new Sequelize(env.DATABASE_URL, {
    dialect: 'postgres',
    logging: env.DB_LOGGING ? (sql) => logger.debug(sql) : false,
    pool: { max: env.DB_POOL_MAX, min: env.DB_POOL_MIN, acquire: 15_000, idle: 10_000 },
    dialectOptions: {
      // Bound every statement so a stuck query cannot hold a pool slot forever.
      statement_timeout: 30_000,
      idle_in_transaction_session_timeout: 60_000,
      ...(env.DB_SSL ? { ssl: { require: true, rejectUnauthorized: true } } : {}),
    },
    define: { underscored: true, timestamps: true },
  });
}

export function getSequelize(): Sequelize {
  if (!instance) instance = createSequelize(getEnv());
  return instance;
}

export async function closeSequelize(): Promise<void> {
  if (instance) {
    await instance.close();
    instance = undefined;
  }
}
