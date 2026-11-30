'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import type { AuthSessionDto } from '@clipo/shared-types';
import { ApiError } from '@/lib/api-client';
import { useAuthRedirect } from '@/stores/auth-redirect-store';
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

/** Records the destination first, so the guest guard and this redirect agree on it. */
function useFinishSignIn() {
  const client = useQueryClient();
  const router = useRouter();
  const setPath = useAuthRedirect((s) => s.setPath);
  return (session: AuthSessionDto, destination: string) => {
    setPath(destination);
    client.setQueryData(SESSION_KEY, session);
    router.replace(destination);
  };
}

export function useLogin(next?: string | null) {
  const finish = useFinishSignIn();
  return useMutation({
    mutationFn: authApi.login,
    onSuccess: (session) => finish(session, safeNext(next)),
  });
}

export function useRegister() {
  const finish = useFinishSignIn();
  return useMutation({
    mutationFn: authApi.register,
    // There is no free tier, so a new workspace's next step is choosing a plan.
    onSuccess: (session) => finish(session, '/billing'),
  });
}

export function useLogout() {
  const client = useQueryClient();
  const router = useRouter();
  const setPath = useAuthRedirect((s) => s.setPath);
  return useMutation({
    mutationFn: authApi.logout,
    // Even if the request fails, drop local state: the user asked to leave.
    onSettled: () => {
      setPath(null);
      client.clear();
      client.setQueryData(SESSION_KEY, null);
      router.replace('/login');
    },
  });
}
