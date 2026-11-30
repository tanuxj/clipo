import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { hasRoleAtLeast, type WorkspaceRole } from '@clipo/shared-types';
import { AppError, ForbiddenError, NotFoundError, UnauthorizedError } from '../errors';
import { ACCESS_COOKIE, CSRF_COOKIE, CSRF_HEADER, REFRESH_COOKIE } from '../../modules/auth/cookies';
import type { SessionsRepository } from '../../modules/auth/sessions.repository';
import type { TokenService } from '../../modules/auth/tokens';
import type { WorkspacesRepository } from '../../modules/workspaces/workspaces.repository';
import type { WorkspaceContext } from '../../modules/workspaces/workspaces.types';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: { userId: string; sessionId: string };
      workspace?: WorkspaceContext;
    }
  }
}

export function requireAuth(req: Request): { userId: string; sessionId: string } {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export function requireWorkspace(req: Request): WorkspaceContext {
  if (!req.workspace) throw new ForbiddenError();
  return req.workspace;
}

/** Verifies the access cookie AND that its session is still live and the user active. */
export function createAuthenticate(tokens: TokenService, sessions: SessionsRepository): RequestHandler {
  return async (req, _res, next) => {
    const token = req.cookies?.[ACCESS_COOKIE] as string | undefined;
    if (!token) throw new UnauthorizedError();
    const claims = await tokens.verifyAccessToken(token);
    if (!claims || !(await sessions.isActive(claims.sessionId, claims.userId))) {
      throw new UnauthorizedError();
    }
    req.auth = { userId: claims.userId, sessionId: claims.sessionId };
    next();
  };
}

/**
 * Tenant guard. Membership is always looked up server-side from the authenticated
 * user - the workspaceId in the URL is just a lookup key, never proof of access.
 * Non-members get 404 so workspace ids can't be probed for existence.
 */
export function createWorkspaceGuard(repo: WorkspacesRepository) {
  return (minimumRole: WorkspaceRole): RequestHandler =>
    async (req, _res, next) => {
      const { userId } = requireAuth(req);
      const { workspaceId } = req.validated?.params as { workspaceId?: string };
      if (!workspaceId) throw new NotFoundError('Workspace not found');

      const membership = await repo.findMembership(workspaceId, userId);
      if (!membership) throw new NotFoundError('Workspace not found');
      if (!hasRoleAtLeast(membership.role, minimumRole)) {
        throw new ForbiddenError('You do not have permission to do that in this workspace');
      }
      req.workspace = { workspaceId, userId, role: membership.role };
      next();
    };
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Double-submit CSRF protection for cookie-authenticated requests. Requests that
 * carry no auth cookies (login, register, anonymous calls) can't be forged
 * against a victim's session, so they are exempt.
 */
export const csrfProtection: RequestHandler = (req, _res, next) => {
  if (!UNSAFE_METHODS.has(req.method)) return next();
  const cookies = req.cookies ?? {};
  if (!cookies[ACCESS_COOKIE] && !cookies[REFRESH_COOKIE]) return next();

  const cookieToken = cookies[CSRF_COOKIE] as string | undefined;
  const headerToken = req.get(CSRF_HEADER);
  if (!cookieToken || !headerToken) {
    throw new AppError(403, 'CSRF_INVALID', 'CSRF token missing');
  }
  const a = Buffer.from(cookieToken);
  const b = Buffer.from(headerToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AppError(403, 'CSRF_INVALID', 'CSRF token invalid');
  }
  next();
};
