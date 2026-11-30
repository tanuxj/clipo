import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import type { ApiErrorBody } from '@clipo/shared-types';
import { AppError, NotFoundError } from '../errors';
import { getLogger } from '../logger/logger';
import { captureException } from '../sentry';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.path} not found`));
};

interface BodyParserError extends Error {
  status?: number;
  type?: string;
}

function normalize(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    return new AppError(422, 'VALIDATION_ERROR', 'Validation failed', {
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  const e = err as BodyParserError;
  if (e?.type === 'entity.parse.failed') return new AppError(400, 'INVALID_JSON', 'Malformed JSON body');
  if (e?.type === 'entity.too.large') return new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) {
    return new AppError(e.status, 'BAD_REQUEST', 'Bad request');
  }
  return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong', { cause: err, expose: false });
}

/** Single place that turns any thrown value into the standard error envelope. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const appError = normalize(err);
  const logger = getLogger();

  if (appError.statusCode >= 500) {
    logger.error({ err: appError.cause ?? err, requestId: req.requestId, path: req.path }, 'unhandled error');
    captureException(appError.cause ?? err, { requestId: req.requestId, path: req.path, method: req.method });
  } else {
    logger.debug({ code: appError.code, requestId: req.requestId }, 'request rejected');
  }

  if (res.headersSent) return res.end();

  const body: ApiErrorBody = {
    error: {
      code: appError.code,
      // 5xx messages are generic by construction; 4xx messages are safe to show.
      message: appError.message,
      ...(appError.details !== undefined ? { details: appError.details } : {}),
      requestId: req.requestId,
    },
  };
  res.status(appError.statusCode).json(body);
};
