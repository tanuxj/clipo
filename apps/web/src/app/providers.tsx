'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { ApiError } from '@/lib/api-client';
import { bindQueryClient } from '@/features/uploads/upload-manager';

export function Providers({ children }: { children: ReactNode }) {
  // One client per browser session; created in state so it is not shared across requests on the server.
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            // Never retry client errors (4xx) - only transient failures.
            retry: (count, error) =>
              !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
          },
        },
      }),
  );

  bindQueryClient(client);

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
