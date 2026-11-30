import type { Request, Response } from 'express';
import type { Env } from '../../config/env';
import { requireAuth } from '../../common/guards/auth.guards';
import type { AuthResult, AuthService, RequestContext } from './auth.service';
import type { TokenService } from './tokens';
import type { LoginBody, RegisterBody } from './auth.validation';
import { clearAuthCookies, CSRF_COOKIE, REFRESH_COOKIE, setAuthCookies, setCsrfCookie } from './cookies';
import { UnauthorizedError } from '../../common/errors';

const contextOf = (req: Request): RequestContext => ({
  userAgent: req.get('user-agent') ?? null,
  ip: req.ip ?? null,
});

export class AuthController {
  constructor(
    private readonly service: AuthService,
    private readonly tokens: TokenService,
    private readonly env: Env,
  ) {}

  private respond(res: Response, status: number, result: AuthResult): void {
    setAuthCookies(res, this.env, result.tokens);
    // Tokens travel only in HttpOnly cookies, never in the body.
    res.status(status).json({ data: { user: result.user, workspaces: result.workspaces } });
  }

  register = async (req: Request, res: Response): Promise<void> => {
    const body = req.validated.body as RegisterBody;
    this.respond(res, 201, await this.service.register(body, contextOf(req)));
  };

  login = async (req: Request, res: Response): Promise<void> => {
    const body = req.validated.body as LoginBody;
    this.respond(res, 200, await this.service.login(body, contextOf(req)));
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    const token = req.cookies?.[REFRESH_COOKIE] as string | undefined;
    if (!token) throw new UnauthorizedError('Session expired. Please log in again.');
    try {
      this.respond(res, 200, await this.service.refresh(token, contextOf(req)));
    } catch (err) {
      if (err instanceof UnauthorizedError) clearAuthCookies(res, this.env);
      throw err;
    }
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    await this.service.logout(req.cookies?.[REFRESH_COOKIE] as string | undefined);
    clearAuthCookies(res, this.env);
    res.status(204).end();
  };

  me = async (req: Request, res: Response): Promise<void> => {
    const { userId } = requireAuth(req);
    // Re-issue the CSRF cookie if the browser lost it, so the SPA can always recover.
    if (!req.cookies?.[CSRF_COOKIE]) {
      setCsrfCookie(res, this.env, this.tokens.generateCsrfToken(), 86_400_000);
    }
    res.json({ data: await this.service.me(userId) });
  };
}
