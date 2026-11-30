'use client';

import Link from 'next/link';
import { hasRoleAtLeast } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import { useSession } from '@/features/auth/use-auth';
import { useProjects } from '@/features/projects/use-projects';
import { useVideos } from '@/features/videos/use-videos';
import { formatBytes, formatDate } from '@/lib/format';
import { useActiveWorkspace } from './use-workspaces';

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-3 border-b border-line p-5 last:border-b-0 sm:border-b-0 sm:border-r sm:last:border-r-0">
      <p className="label text-muted-foreground">{label}</p>
      <p className="display text-4xl">{value}</p>
    </div>
  );
}

/** Overview built only from real API data; counts are zero (not hidden or faked) in a new workspace. */
export function DashboardOverview() {
  const { data } = useSession();
  const workspace = useActiveWorkspace();
  const projects = useProjects({ page: 1, pageSize: 1 });
  const uploaded = useVideos({ page: 1, pageSize: 5, status: 'UPLOADED' });
  const firstName = data?.user.name.split(' ')[0];
  const canUpload = workspace ? hasRoleAtLeast(workspace.role, 'EDITOR') : false;
  const loading = projects.isPending || uploaded.isPending;

  const recent = uploaded.data?.items ?? [];

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="display text-4xl">{firstName ? `Welcome, ${firstName}` : 'Dashboard'}</h1>
          {workspace && (
            <p className="label text-muted-foreground">
              {workspace.name} · {workspace.role}
            </p>
          )}
        </div>
        {canUpload && (
          <Button asChild>
            <Link href="/projects">Upload a video</Link>
          </Button>
        )}
      </div>

      <div className="grid overflow-hidden rounded-lg border border-line bg-surface sm:grid-cols-2">
        <Stat label="Projects" value={loading ? '–' : String(projects.data?.total ?? 0)} />
        <Stat label="Videos uploaded" value={loading ? '–' : String(uploaded.data?.total ?? 0)} />
      </div>

      <section className="space-y-3">
        <h2 className="label">Recent uploads</h2>
        {!loading && recent.length === 0 && (
          <div className="rounded-lg border border-dashed border-line bg-surface p-8">
            <h3 className="label">No videos yet</h3>
            <p className="mt-2 max-w-prose text-sm text-muted-foreground">
              {canUpload
                ? 'Create a project and upload your first long video to get started.'
                : 'Videos uploaded by editors in this workspace will appear here.'}
            </p>
          </div>
        )}
        {recent.length > 0 && (
          <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
            {recent.map((v) => (
              <li key={v.id} className="flex items-center justify-between gap-4 px-5 py-3">
                <div className="min-w-0">
                  <Link href={`/projects/${v.projectId}`} className="block truncate text-sm font-medium underline-offset-4 hover:underline">
                    {v.fileName}
                  </Link>
                  <p className="truncate text-xs text-muted-foreground">
                    {v.projectName} · {formatBytes(v.sizeBytes)} · {formatDate(v.createdAt)}
                  </p>
                </div>
                <StatusBadge status={v.status} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
