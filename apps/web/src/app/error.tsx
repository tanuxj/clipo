'use client';

import { useEffect } from 'react';
import { Button } from '@/components/ui/button';

export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    // Sentry capture is added with the monitoring milestone; keep the digest for log correlation.
    console.error('Unhandled UI error', error.digest);
  }, [error]);

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-start justify-center gap-4 px-4">
      <h1 className="text-2xl font-semibold tracking-tight">Something went wrong</h1>
      <p className="text-sm text-muted-foreground">
        An unexpected error occurred. You can try again, and if it keeps happening let us know.
        {error.digest ? ` Reference: ${error.digest}` : ''}
      </p>
      <Button onClick={reset}>Try again</Button>
    </main>
  );
}
