import Link from 'next/link';
import type { ReactNode } from 'react';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-sm flex-col justify-center gap-8 px-4 py-12">
      <Link href="/" className="text-base font-semibold tracking-tight">
        Clipo
      </Link>
      {children}
    </main>
  );
}
