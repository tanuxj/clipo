import type { ReactNode } from 'react';
import { Wordmark } from '@/components/layout/wordmark';
import { GuestGate } from '@/features/auth/auth-gates';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center gap-8 px-4 py-12">
      <Wordmark />
      <div className="rounded-2xl border border-line bg-surface p-6 sm:p-8">
        <GuestGate>{children}</GuestGate>
      </div>
    </main>
  );
}
