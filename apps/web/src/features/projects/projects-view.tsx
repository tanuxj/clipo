'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { hasRoleAtLeast } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Pager } from '@/components/ui/pager';
import { ApiError } from '@/lib/api-client';
import { formatDate } from '@/lib/format';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { useBillingOverview } from '@/features/billing/use-billing';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';
import { useCreateProject, useProjects } from './use-projects';

const schema = z.object({
  name: z.string().trim().min(1, 'Enter a project name').max(120, 'Use 120 characters or fewer'),
});
type Values = z.infer<typeof schema>;

function CreateProjectForm({ onDone }: { onDone: () => void }) {
  const create = useCreateProject();
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<Values>({ resolver: zodResolver(schema) });

  return (
    <form
      noValidate
      className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-surface p-4"
      onSubmit={handleSubmit((values) =>
        create.mutate(values, {
          onSuccess: () => {
            reset();
            onDone();
          },
        }),
      )}
    >
      <div className="min-w-[240px] flex-1">
        <FormField label="Project name" autoFocus error={errors.name?.message} {...register('name')} />
      </div>
      <Button type="submit" disabled={create.isPending}>
        {create.isPending ? 'Creating…' : 'Create project'}
      </Button>
      <Button type="button" variant="ghost" onClick={onDone}>
        Cancel
      </Button>
      {create.error && (
        <p role="alert" className="basis-full text-sm text-destructive">
          {create.error instanceof ApiError ? create.error.message : 'Could not create the project.'}
        </p>
      )}
    </form>
  );
}

export function ProjectsView() {
  const ws = useActiveWorkspace();
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const search = useDebouncedValue(q.trim(), 300);
  const projects = useProjects({ page, q: search || undefined });
  const billing = useBillingOverview();
  // The server enforces the plan; the UI just avoids offering what would be refused. Loading counts as allowed.
  const entitled = billing.data?.entitled ?? true;
  const canCreate = ws ? hasRoleAtLeast(ws.role, 'EDITOR') && entitled : false;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="display text-4xl">Projects</h1>
        {canCreate && !creating && <Button onClick={() => setCreating(true)}>New project</Button>}
      </div>

      {creating && <CreateProjectForm onDone={() => setCreating(false)} />}

      <Input
        aria-label="Search projects"
        placeholder="Search projects"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setPage(1);
        }}
        className="max-w-xs"
      />

      {projects.isPending && <p className="text-sm text-muted-foreground">Loading projects…</p>}
      {projects.isError && <p role="alert" className="text-sm text-destructive">Could not load projects.</p>}

      {projects.data && projects.data.total === 0 && (
        <div className="rounded-lg border border-dashed border-line bg-surface p-8">
          <h2 className="label">{search ? 'No projects match' : 'No projects yet'}</h2>
          <p className="mt-2 max-w-prose text-sm text-muted-foreground">
            {search
              ? 'Try a different search.'
              : canCreate
                ? 'A project groups the videos you want to turn into clips. Create one to start uploading.'
                : !entitled
                  ? 'You need an active plan to create projects. See Billing to choose one.'
                  : 'Ask an editor in this workspace to create a project.'}
          </p>
        </div>
      )}

      {projects.data && projects.data.total > 0 && (
        <>
          <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface" data-testid="project-list">
            {projects.data.items.map((p) => (
              <li key={p.id}>
                <Link href={`/projects/${p.id}`} className="flex items-center justify-between gap-4 px-5 py-4 transition-colors hover:bg-muted">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{p.name}</p>
                    {p.description && <p className="truncate text-sm text-muted-foreground">{p.description}</p>}
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="label">
                      {p.videoCount} video{p.videoCount === 1 ? '' : 's'}
                    </p>
                    <p className="text-xs text-muted-foreground">{formatDate(p.createdAt)}</p>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
          <Pager page={projects.data.page} pageSize={projects.data.pageSize} total={projects.data.total} onPage={setPage} />
        </>
      )}
    </div>
  );
}
