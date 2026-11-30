'use client';

import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api-client';

/** Real reachability signal from the API root - not a decorative indicator. */
export function useApiStatus() {
  return useQuery({
    queryKey: ['api', 'status'],
    queryFn: () => apiRequest<{ name: string; version: string }>('/'),
    refetchInterval: 30_000,
    retry: 1,
  });
}
