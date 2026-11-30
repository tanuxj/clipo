import { Router, type RequestHandler } from 'express';
import { validate } from '../../common/middleware/validate';
import type { AuthController } from './auth.controller';
import { loginBody, registerBody } from './auth.validation';

export function createAuthRouter(deps: {
  controller: AuthController;
  authenticate: RequestHandler;
  /** Tight limiter for credential endpoints (brute-force / credential-stuffing defense). */
  limiter?: RequestHandler;
}): Router {
  const { controller, authenticate, limiter } = deps;
  const router = Router();
  const limited = limiter ? [limiter] : [];

  router.post('/register', ...limited, validate({ body: registerBody }), controller.register);
  router.post('/login', ...limited, validate({ body: loginBody }), controller.login);
  router.post('/refresh', ...limited, controller.refresh);
  router.post('/logout', controller.logout);
  router.get('/me', authenticate, controller.me);

  return router;
}
