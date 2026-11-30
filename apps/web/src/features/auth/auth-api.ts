import type { AuthSessionDto } from '@clipo/shared-types';
import { apiRequest } from '@/lib/api-client';

export const authApi = {
  me: () => apiRequest<AuthSessionDto>('/auth/me'),
  login: (body: { email: string; password: string }) =>
    apiRequest<AuthSessionDto>('/auth/login', { method: 'POST', body }),
  register: (body: { name: string; email: string; password: string }) =>
    apiRequest<AuthSessionDto>('/auth/register', { method: 'POST', body }),
  logout: () => apiRequest<void>('/auth/logout', { method: 'POST' }),
};

/** Only same-site relative paths are honoured, so `?next=` can't become an open redirect. */
export function safeNext(next: string | null | undefined, fallback = '/dashboard'): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return fallback;
  return next;
}
