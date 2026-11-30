import type { RequestHandler } from 'express';
import { rateLimit, type Options } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import type { Redis } from 'ioredis';
import { RateLimitedError } from '../errors';

export interface RateLimitConfig {
  windowMs: number;
  limit: number;
  /** Distinguishes counters, e.g. "global", "login". */
  prefix: string;
}

/**
 * Redis-backed so limits hold across API replicas. If Redis is unavailable the
 * request is allowed (passOnStoreError) - rate limiting must never take the API down.
 * Pass `redis: undefined` (tests) for an in-memory store.
 */
export function createRateLimiter(config: RateLimitConfig, redis?: Redis): RequestHandler {
  const options: Partial<Options> = {
    windowMs: config.windowMs,
    limit: config.limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    passOnStoreError: true,
    handler: (_req, _res, next) => next(new RateLimitedError()),
  };
  if (redis) {
    options.store = new RedisStore({
      prefix: `rl:${config.prefix}:`,
      sendCommand: (command: string, ...args: string[]) =>
        redis.call(command, ...args) as Promise<never>,
    });
  }
  return rateLimit(options);
}
