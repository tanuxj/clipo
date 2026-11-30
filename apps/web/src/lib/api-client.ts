import type { ApiErrorBody, ApiSuccessBody } from '@clipo/shared-types';
import { env } from './env';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  /** Abort after this many ms (default 15s). */
  timeoutMs?: number;
}

const CSRF_COOKIE = 'clipo_csrf';
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** A 401 from these means "wrong credentials / no session", not "access token expired". */
const NO_REFRESH_PATHS = ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout'];

function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const hit = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
  return hit ? decodeURIComponent(hit.slice(name.length + 1)) : undefined;
}

let refreshInFlight: Promise<boolean> | null = null;

/** Single-flight: concurrent 401s share one refresh, so the token is rotated once. */
function refreshSession(): Promise<boolean> {
  refreshInFlight ??= (async () => {
    try {
      const res = await fetch(`${env.NEXT_PUBLIC_API_URL}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-CSRF-Token': readCookie(CSRF_COOKIE) ?? '' },
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

/**
 * Typed fetch wrapper around the Clipo API envelope. Sends session cookies,
 * echoes the CSRF cookie in a header for state-changing calls, and transparently
 * refreshes an expired session once before giving up.
 */
export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, timeoutMs = 15_000, headers, method = 'GET', ...init } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const send = () => {
    const csrf = UNSAFE.has(method) ? readCookie(CSRF_COOKIE) : undefined;
    return fetch(`${env.NEXT_PUBLIC_API_URL}${path}`, {
      ...init,
      method,
      credentials: 'include',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };

  try {
    let res = await send();
    if (res.status === 401 && !NO_REFRESH_PATHS.includes(path) && (await refreshSession())) {
      res = await send();
    }

    if (res.status === 204) return undefined as T;
    const json = (await res.json().catch(() => null)) as ApiSuccessBody<T> | ApiErrorBody | null;

    if (!res.ok) {
      const err = json && 'error' in json ? json.error : undefined;
      throw new ApiError(
        res.status,
        err?.code ?? 'HTTP_ERROR',
        err?.message ?? `Request failed (${res.status})`,
        err?.requestId,
        err?.details,
      );
    }
    return (json as ApiSuccessBody<T>).data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(0, 'TIMEOUT', 'The request timed out. Please try again.');
    }
    throw new ApiError(0, 'NETWORK_ERROR', 'Could not reach the server. Check your connection.');
  } finally {
    clearTimeout(timer);
  }
}
