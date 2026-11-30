import { Redis } from 'ioredis';
import { getEnv } from '../config/env';
import { getLogger } from './logger/logger';

let instance: Redis | undefined;

/**
 * Redis is used for cache, locks and rate limiting only (spec §4) - never as the
 * source of truth for jobs. Commands fail fast when Redis is down rather than
 * queueing indefinitely.
 */
export function getRedis(): Redis {
  if (!instance) {
    const logger = getLogger().child({ component: 'redis' });
    instance = new Redis(getEnv().REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
      connectTimeout: 5000,
      retryStrategy: (times) => Math.min(times * 200, 3000),
    });
    instance.on('error', (err) => logger.warn({ err: err.message }, 'redis error'));
    instance.on('reconnecting', () => logger.warn('redis reconnecting'));
  }
  return instance;
}

export async function connectRedis(): Promise<void> {
  const client = getRedis();
  if (client.status === 'wait' || client.status === 'end') await client.connect();
}

export async function closeRedis(): Promise<void> {
  if (instance) {
    try {
      await instance.quit();
    } catch {
      instance.disconnect();
    }
    instance = undefined;
  }
}
