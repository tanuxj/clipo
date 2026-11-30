import type { CookieOptions, Response } from 'express';
import { cookieSecure, type Env } from '../../config/env';

export const ACCESS_COOKIE = 'clipo_at';
export const REFRESH_COOKIE = 'clipo_rt';
export const CSRF_COOKIE = 'clipo_csrf';
export const CSRF_HEADER = 'x-csrf-token';

/** The refresh cookie is only ever sent to the auth endpoints. */
const REFRESH_PATH = '/api/v1/auth';

export interface AuthCookieValues {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  refreshExpiresAt: Date;
}

function base(env: Env): CookieOptions {
  return {
    secure: cookieSecure(env),
    sameSite: 'lax',
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  };
}

export function setAuthCookies(res: Response, env: Env, values: AuthCookieValues): void {
  const refreshMaxAge = Math.max(0, values.refreshExpiresAt.getTime() - Date.now());
  res.cookie(ACCESS_COOKIE, values.accessToken, {
    ...base(env),
    httpOnly: true,
    path: '/',
    maxAge: env.ACCESS_TOKEN_TTL_SECONDS * 1000,
  });
  res.cookie(REFRESH_COOKIE, values.refreshToken, {
    ...base(env),
    httpOnly: true,
    path: REFRESH_PATH,
    maxAge: refreshMaxAge,
  });
  setCsrfCookie(res, env, values.csrfToken, refreshMaxAge);
}

/** Readable by JS on purpose (double-submit token); carries no authority by itself. */
export function setCsrfCookie(res: Response, env: Env, token: string, maxAgeMs: number): void {
  res.cookie(CSRF_COOKIE, token, { ...base(env), httpOnly: false, path: '/', maxAge: maxAgeMs });
}

export function clearAuthCookies(res: Response, env: Env): void {
  const opts = base(env);
  res.clearCookie(ACCESS_COOKIE, { ...opts, httpOnly: true, path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...opts, httpOnly: true, path: REFRESH_PATH });
  res.clearCookie(CSRF_COOKIE, { ...opts, httpOnly: false, path: '/' });
}
