'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import type { AuthSessionDto } from '@clipo/shared-types';
import { ApiError } from '@/lib/api-client';
import { authApi, safeNext } from './auth-api';

export const SESSION_KEY = ['session'] as const;

/**
 * The current session. `data` is the session when signed in, `null` when
 * anonymous (a 401 is an answer, not an error), and errors only for real failures.
 */
export function useSession() {
  return useQuery({
    queryKey: SESSION_KEY,
    queryFn: async (): Promise<AuthSessionDto | null> => {
      try {
        return await authApi.me();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 60_000,
    retry: false,
  });
}

export function useLogin(next?: string | null) {
  const client = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: authApi.login,
    onSuccess: (session) => {
      client.setQueryData(SESSION_KEY, session);
      router.replace(safeNext(next));
    },
  });
}

export function useRegister() {
  const client = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: authApi.register,
    onSuccess: (session) => {
      client.setQueryData(SESSION_KEY, session);
      router.replace('/dashboard');
    },
  });
}

export function useLogout() {
  const client = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: authApi.logout,
    // Even if the request fails, drop local state: the user asked to leave.
    onSettled: () => {
      client.clear();
      client.setQueryData(SESSION_KEY, null);
      router.replace('/login');
    },
  });
}
