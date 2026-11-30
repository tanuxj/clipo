'use client';

import { Menu, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { useLogout, useSession } from '@/features/auth/use-auth';
import { PlanBanner } from '@/features/billing/plan-banner';
import { UploadTray } from '@/features/uploads/upload-tray';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';
import { useApiStatus } from '@/hooks/use-api-status';
import { cn } from '@/lib/utils';
import { useUiStore } from '@/stores/ui-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { Wordmark } from './wordmark';

const NAV = [
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/projects', label: 'Projects' },
  { href: '/videos', label: 'Videos' },
  { href: '/clips', label: 'Clips' },
  { href: '/billing', label: 'Billing' },
  { href: '/settings', label: 'Settings' },
];

function ApiStatus() {
  const { isPending, isError } = useApiStatus();
  const text = isPending ? 'Checking API' : isError ? 'API unreachable' : 'API connected';
  return (
    <p className="label flex items-center gap-2 text-muted-foreground" role="status">
      <span
        aria-hidden
        className={cn('h-2 w-2 rounded-full', isPending ? 'bg-muted-foreground/40' : isError ? 'bg-destructive' : 'bg-success')}
      />
      {text}
    </p>
  );
}

function AccountPanel() {
  const { data } = useSession();
  const active = useActiveWorkspace();
  const setActive = useWorkspaceStore((s) => s.setActiveWorkspaceId);
  const logout = useLogout();
  if (!data) return null;

  return (
    <div className="space-y-4 border-t border-line p-4">
      <div className="space-y-1.5">
        <p className="label text-muted-foreground">Workspace</p>
        {data.workspaces.length > 1 ? (
          <select
            aria-label="Active workspace"
            value={active?.id}
            onChange={(e) => setActive(e.target.value)}
            className="h-10 w-full rounded-md border border-line bg-surface px-2 text-sm"
          >
            {data.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        ) : (
          <p className="truncate text-sm font-medium">{active?.name}</p>
        )}
      </div>
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{data.user.name}</p>
        <p className="truncate text-xs text-muted-foreground">{data.user.email}</p>
      </div>
      <Button variant="outline" size="sm" className="w-full" disabled={logout.isPending} onClick={() => logout.mutate()}>
        {logout.isPending ? 'Logging out…' : 'Log out'}
      </Button>
    </div>
  );
}

export function DashboardShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { sidebarOpen, setSidebarOpen, toggleSidebar } = useUiStore();

  return (
    <div className="min-h-screen md:grid md:grid-cols-[240px_1fr]">
      {sidebarOpen && (
        <button
          aria-label="Close menu"
          className="fixed inset-0 z-30 bg-ink/40 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex w-[240px] flex-col border-r border-line bg-surface transition-transform md:static md:translate-x-0',
          sidebarOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div className="hairline-b flex h-16 items-center px-5">
          <Wordmark href="/dashboard" />
        </div>
        <nav className="flex flex-1 flex-col gap-1 p-3" aria-label="Main">
          {NAV.map((item) => {
            const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setSidebarOpen(false)}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'label rounded-full px-4 py-2.5 transition-colors',
                  active ? 'bg-ink text-ink-foreground' : 'hover:bg-muted',
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
        <AccountPanel />
        <div className="border-t border-line px-5 py-3">
          <ApiStatus />
        </div>
      </aside>

      <div className="min-w-0">
        <header className="hairline-b flex h-16 items-center px-3 md:hidden">
          <Button variant="ghost" size="icon" aria-label="Toggle menu" onClick={toggleSidebar}>
            {sidebarOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </Button>
        </header>
        <PlanBanner />
        <main className="p-6 sm:p-10">{children}</main>
        <UploadTray />
      </div>
    </div>
  );
}
