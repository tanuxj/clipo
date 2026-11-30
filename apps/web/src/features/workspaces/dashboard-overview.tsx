'use client';

import { EmptyState } from '@/components/ui/empty-state';
import { useSession } from '@/features/auth/use-auth';
import { useActiveWorkspace } from './use-workspaces';

export function DashboardOverview() {
  const { data } = useSession();
  const workspace = useActiveWorkspace();
  const firstName = data?.user.name.split(' ')[0];

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h1 className="display text-4xl">{firstName ? `Welcome, ${firstName}` : 'Dashboard'}</h1>
        {workspace && (
          <p className="label text-muted-foreground">
            {workspace.name} · {workspace.role}
          </p>
        )}
      </div>
      <EmptyState
        title="No videos yet"
        description="Your projects, videos, clips and usage will appear here once uploads are available. Nothing on this page is sample data."
      />
    </div>
  );
}
