'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { useAuthRedirect } from '@/stores/auth-redirect-store';
import { useSession } from './use-auth';

function FullPageStatus({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center p-6" role="status">
      {children}
    </div>
  );
}

/** Wraps pages that need a signed-in user. Redirects anonymous visitors to /login. */
export function AuthGate({ children }: { children: ReactNode }) {
  const { data, isPending, isError, refetch } = useSession();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (data === null) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [data, pathname, router]);

  if (isPending) return <FullPageStatus><p className="label text-muted-foreground">Loading</p></FullPageStatus>;
  if (isError) {
    return (
      <FullPageStatus>
        <div className="space-y-3 text-center">
          <p className="text-sm text-muted-foreground">We could not reach the server.</p>
          <Button onClick={() => void refetch()}>Retry</Button>
        </div>
      </FullPageStatus>
    );
  }
  if (data === null) return null; // redirecting
  return <>{children}</>;
}

/** Wraps login/register. Signed-in visitors are sent to the dashboard instead. */
export function GuestGate({ children }: { children: ReactNode }) {
  const { data } = useSession();
  const router = useRouter();
  // A sign-in in progress names its own destination; a visitor who was already signed in goes to the dashboard.
  const destination = useAuthRedirect((s) => s.path) ?? '/dashboard';

  useEffect(() => {
    if (data) router.replace(destination);
  }, [data, destination, router]);

  if (data) return null; // redirecting
  return <>{children}</>;
}
