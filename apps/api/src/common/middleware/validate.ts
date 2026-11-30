import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';
import { ValidationError } from '../errors';

interface Schemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

/**
 * Validates and replaces body/query/params with the parsed (typed, stripped) value.
 * Express 5 makes req.query a getter, so parsed values are stored on `req.validated`.
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      validated: { body?: unknown; query?: unknown; params?: unknown };
    }
  }
}

export const validate =
  (schemas: Schemas): RequestHandler =>
  (req, _res, next) => {
    const issues: { in: string; path: string; message: string }[] = [];
    req.validated = {};
    for (const key of ['body', 'query', 'params'] as const) {
      const schema = schemas[key];
      if (!schema) continue;
      const result = schema.safeParse(req[key]);
      if (result.success) {
        req.validated[key] = result.data;
      } else {
        for (const issue of result.error.issues) {
          issues.push({ in: key, path: issue.path.join('.'), message: issue.message });
        }
      }
    }
    if (issues.length) return next(new ValidationError('Request validation failed', issues));
    next();
  };
