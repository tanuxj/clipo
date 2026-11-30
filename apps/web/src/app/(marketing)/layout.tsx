import Link from 'next/link';
import type { ReactNode } from 'react';
import { Wordmark } from '@/components/layout/wordmark';
import { Button } from '@/components/ui/button';

export default function MarketingLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="hairline-b">
        <div className="frame flex h-16 items-stretch">
          <div className="flex items-center px-6">
            <Wordmark />
          </div>
          <div className="flex-1" />
          <Link
            href="/pricing"
            className="label flex items-center border-l border-line px-6 transition-colors hover:bg-muted"
          >
            Pricing
          </Link>
          <Link
            href="/login"
            className="label flex items-center border-l border-line px-6 transition-colors hover:bg-muted"
          >
            Log in
          </Link>
          <div className="flex items-center border-l border-line px-3">
            <Button asChild variant="accent" size="sm">
              <Link href="/register">Get started</Link>
            </Button>
          </div>
        </div>
      </header>

      <main className="flex-1">{children}</main>

      <footer className="border-t border-line">
        <div className="frame label px-6 py-6 text-muted-foreground">
          © {new Date().getFullYear()} Clipo
        </div>
      </footer>
    </div>
  );
}
