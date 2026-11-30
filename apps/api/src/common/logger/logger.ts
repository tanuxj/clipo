import pino, { type Logger } from 'pino';
import { getEnv } from '../../config/env';

/** Never let these reach logs (spec §13: secrets and logging). */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.apiKey',
  '*.signedUrl',
  '*.uploadUrl',
  '*.downloadUrl',
];

let instance: Logger | undefined;

export function getLogger(): Logger {
  if (!instance) {
    const env = getEnv();
    instance = pino({
      level: env.LOG_LEVEL,
      base: { service: env.SERVICE_NAME, env: env.NODE_ENV },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      formatters: { level: (label) => ({ level: label }) },
      ...(env.NODE_ENV === 'development'
        ? { transport: { target: 'pino-pretty', options: { colorize: true, singleLine: true } } }
        : {}),
    });
  }
  return instance;
}
