'use client';

import { Menu, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { useApiStatus } from '@/hooks/use-api-status';
import { cn } from '@/lib/utils';
import { useUiStore } from '@/stores/ui-store';

const NAV = [
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/projects', label: 'Projects' },
  { href: '/videos', label: 'Videos' },
  { href: '/clips', label: 'Clips' },
  { href: '/settings', label: 'Settings' },
];

function ApiStatus() {
  const { isPending, isError } = useApiStatus();
  const label = isPending ? 'Checking API…' : isError ? 'API unreachable' : 'API connected';
  return (
    <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
      <span
        aria-hidden
        className={cn('h-2 w-2 rounded-full', isPending ? 'bg-muted-foreground/40' : isError ? 'bg-destructive' : 'bg-emerald-600')}
      />
      {label}
    </p>
  );
}

export function DashboardShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { sidebarOpen, setSidebarOpen, toggleSidebar } = useUiStore();

  return (
    <div className="min-h-screen md:grid md:grid-cols-[220px_1fr]">
      {sidebarOpen && (
        <button
          aria-label="Close menu"
          className="fixed inset-0 z-30 bg-foreground/30 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex w-[220px] flex-col border-r bg-background p-4 transition-transform md:static md:translate-x-0',
          sidebarOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <Link href="/dashboard" className="mb-6 text-base font-semibold tracking-tight">
          Clipo
        </Link>
        <nav className="flex flex-1 flex-col gap-0.5" aria-label="Main">
          {NAV.map((item) => {
            const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setSidebarOpen(false)}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'rounded-md px-3 py-2 text-sm transition-colors hover:bg-muted',
                  active && 'bg-muted font-medium',
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
        <ApiStatus />
      </aside>

      <div className="min-w-0">
        <header className="flex h-14 items-center border-b px-4 md:hidden">
          <Button variant="ghost" size="icon" aria-label="Toggle menu" onClick={toggleSidebar}>
            {sidebarOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </Button>
        </header>
        <main className="p-4 sm:p-8">{children}</main>
      </div>
    </div>
  );
}
