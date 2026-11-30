'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { hasRoleAtLeast } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { ConfirmButton } from '@/components/ui/confirm-button';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api-client';
import { Dropzone } from '@/features/uploads/dropzone';
import { InterruptedUploads } from '@/features/uploads/interrupted-uploads';
import { useVideos } from '@/features/videos/use-videos';
import { VideoList } from '@/features/videos/video-list';
import { useBillingOverview } from '@/features/billing/use-billing';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';
import { useDeleteProject, useProject, useUpdateProject } from './use-projects';

function RenameForm({ projectId, name, onDone }: { projectId: string; name: string; onDone: () => void }) {
  const update = useUpdateProject(projectId);
  const [value, setValue] = useState(name);
  const valid = value.trim().length > 0 && value.trim().length <= 120;
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) update.mutate({ name: value.trim() }, { onSuccess: onDone });
      }}
    >
      <Input aria-label="Project name" value={value} onChange={(e) => setValue(e.target.value)} className="max-w-sm" autoFocus />
      <Button type="submit" size="sm" disabled={!valid || update.isPending}>
        Save
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onDone}>
        Cancel
      </Button>
      {update.error && (
        <p role="alert" className="basis-full text-sm text-destructive">
          {update.error instanceof ApiError ? update.error.message : 'Could not rename the project.'}
        </p>
      )}
    </form>
  );
}

export function ProjectDetailView() {
  const { projectId } = useParams<{ projectId: string }>();
  const router = useRouter();
  const ws = useActiveWorkspace();
  const project = useProject(projectId);
  const [page, setPage] = useState(1);
  const [renaming, setRenaming] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const videos = useVideos({ page, projectId, pageSize: 10 });
  const remove = useDeleteProject();

  const billing = useBillingOverview();
  const entitled = billing.data?.entitled ?? true;
  const canEdit = ws ? hasRoleAtLeast(ws.role, 'EDITOR') : false;
  const canUpload = canEdit && entitled;
  const canDelete = ws ? hasRoleAtLeast(ws.role, 'ADMIN') : false;

  if (project.isPending) return <p className="text-sm text-muted-foreground">Loading project…</p>;
  if (project.isError) {
    const missing = project.error instanceof ApiError && project.error.status === 404;
    return (
      <div className="space-y-4">
        <h1 className="display text-4xl">{missing ? 'Project not found' : 'Something went wrong'}</h1>
        <p className="text-sm text-muted-foreground">
          {missing ? 'It may have been deleted, or it belongs to another workspace.' : 'We could not load this project.'}
        </p>
        <Button asChild>
          <Link href="/projects">Back to projects</Link>
        </Button>
      </div>
    );
  }

  const p = project.data;
  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <Link href="/projects" className="label text-muted-foreground underline-offset-4 hover:underline">
          ← Projects
        </Link>
        {renaming ? (
          <RenameForm projectId={p.id} name={p.name} onDone={() => setRenaming(false)} />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h1 className="display text-4xl">{p.name}</h1>
            <div className="flex gap-2">
              {canEdit && (
                <Button variant="outline" size="sm" onClick={() => setRenaming(true)}>
                  Rename
                </Button>
              )}
              {canDelete && (
                <ConfirmButton
                  variant="outline"
                  size="sm"
                  confirmLabel="Confirm delete"
                  disabled={remove.isPending}
                  onConfirm={() =>
                    remove.mutate(p.id, {
                      onSuccess: () => router.replace('/projects'),
                      onError: (e) => setDeleteError(e instanceof ApiError ? e.message : 'Could not delete the project.'),
                    })
                  }
                >
                  Delete project
                </ConfirmButton>
              )}
            </div>
          </div>
        )}
        {p.description && <p className="max-w-prose text-sm text-muted-foreground">{p.description}</p>}
        {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
      </div>

      {canEdit && !entitled && (
        <div className="rounded-lg border border-dashed border-line bg-surface p-6" data-testid="upload-locked">
          <p className="label">Uploads are paused</p>
          <p className="mt-2 text-sm text-muted-foreground">
            Uploading needs an active plan.{' '}
            <Link href="/billing" className="text-foreground underline underline-offset-4">
              See Billing
            </Link>
            . Your existing videos below stay available.
          </p>
        </div>
      )}
      {canUpload && ws && (
        <>
          <Dropzone workspaceId={ws.id} projectId={p.id} projectName={p.name} />
          <InterruptedUploads workspaceId={ws.id} projectId={p.id} projectName={p.name} />
        </>
      )}

      <section className="space-y-3">
        <h2 className="label">Videos</h2>
        <VideoList
          data={videos.data}
          isPending={videos.isPending}
          isError={videos.isError}
          onPage={setPage}
          emptyTitle="No videos in this project"
          emptyHint={canEdit ? 'Upload a video above. It appears here as soon as the upload starts.' : 'Videos uploaded by editors will appear here.'}
        />
      </section>
    </div>
  );
}
