'use client';

import Link from 'next/link';
import { Fragment, useState } from 'react';
import { hasRoleAtLeast, type Page, type SourceVideoDto } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { ConfirmButton } from '@/components/ui/confirm-button';
import { Pager } from '@/components/ui/pager';
import { StatusBadge } from '@/components/ui/status-badge';
import { ApiError } from '@/lib/api-client';
import { formatBytes, formatDate } from '@/lib/format';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';
import { downloadVideo, useDeleteVideo } from './use-videos';
import { ProcessingCell, ProcessingPanel } from './processing-panel';
import { VideoPlayer } from './video-player';

interface VideoListProps {
  data: Page<SourceVideoDto> | undefined;
  isPending: boolean;
  isError: boolean;
  onPage: (page: number) => void;
  showProject?: boolean;
  emptyTitle: string;
  emptyHint: string;
}

/** Library table shared by the Videos page and each project page. Real rows only. */
export function VideoList({ data, isPending, isError, onPage, showProject = false, emptyTitle, emptyHint }: VideoListProps) {
  const ws = useActiveWorkspace();
  const remove = useDeleteVideo();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [seek, setSeek] = useState<{ seconds: number; nonce: number } | undefined>();
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const canEdit = ws ? hasRoleAtLeast(ws.role, 'EDITOR') : false;
  const preview = data?.items.find((v) => v.id === previewId);

  async function download(id: string) {
    setMessage(null);
    try {
      await downloadVideo(ws!.id, id);
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : 'Could not start the download.');
    }
  }

  if (isPending) return <p className="text-sm text-muted-foreground">Loading videos…</p>;
  if (isError) return <p role="alert" className="text-sm text-destructive">Could not load videos.</p>;
  if (!data || data.total === 0) {
    return (
      <div className="rounded-lg border border-dashed border-line bg-surface p-8">
        <h2 className="label">{emptyTitle}</h2>
        <p className="mt-2 max-w-prose text-sm text-muted-foreground">{emptyHint}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {preview && <VideoPlayer videoId={preview.id} title={preview.fileName} seek={seek} onClose={() => setPreviewId(null)} />}
      {message && <p role="alert" className="text-sm text-destructive">{message}</p>}

      <div className="overflow-x-auto rounded-lg border border-line bg-surface">
        <table className="w-full min-w-[760px] text-left text-sm">
          <thead>
            <tr className="border-b border-line">
              <th className="label px-4 py-3 font-medium text-muted-foreground">File</th>
              {showProject && <th className="label px-4 py-3 font-medium text-muted-foreground">Project</th>}
              <th className="label px-4 py-3 font-medium text-muted-foreground">Size</th>
              <th className="label px-4 py-3 font-medium text-muted-foreground">Upload</th>
              <th className="label px-4 py-3 font-medium text-muted-foreground">Processing</th>
              <th className="label px-4 py-3 font-medium text-muted-foreground">Added</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody>
            {data.items.map((v) => (
              <Fragment key={v.id}>
              <tr className="border-b border-line last:border-b-0" data-testid="video-row">
                <td className="max-w-[260px] px-4 py-3">
                  <p className="truncate font-medium">{v.fileName}</p>
                  {v.errorMessage && v.status !== 'UPLOADED' && (
                    <p className="truncate text-xs text-muted-foreground" title={v.errorMessage}>
                      {v.errorMessage}
                    </p>
                  )}
                </td>
                {showProject && (
                  <td className="px-4 py-3">
                    <Link href={`/projects/${v.projectId}`} className="underline underline-offset-4">
                      {v.projectName}
                    </Link>
                  </td>
                )}
                <td className="px-4 py-3 text-muted-foreground">{formatBytes(v.sizeBytes)}</td>
                <td className="px-4 py-3">
                  <StatusBadge status={v.status} />
                </td>
                <td className="px-4 py-3">
                  <ProcessingCell video={v} />
                </td>
                <td className="px-4 py-3 text-muted-foreground">{formatDate(v.createdAt)}</td>
                <td className="px-4 py-3">
                  <div className="flex justify-end gap-1">
                    {v.status === 'UPLOADED' && (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-expanded={detailsId === v.id}
                          onClick={() => setDetailsId(detailsId === v.id ? null : v.id)}
                        >
                          {detailsId === v.id ? 'Hide details' : 'Details'}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setPreviewId(v.id)}>
                          Preview
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void download(v.id)}>
                          Download
                        </Button>
                      </>
                    )}
                    {canEdit && (
                      <ConfirmButton
                        size="sm"
                        variant="ghost"
                        confirmLabel="Confirm delete"
                        disabled={remove.isPending}
                        onConfirm={() => {
                          if (previewId === v.id) setPreviewId(null);
                          remove.mutate(v.id, {
                            onError: (e) => setMessage(e instanceof ApiError ? e.message : 'Could not delete the video.'),
                          });
                        }}
                      >
                        Delete
                      </ConfirmButton>
                    )}
                  </div>
                </td>
              </tr>
              {detailsId === v.id && (
                <tr className="border-b border-line bg-muted/30 last:border-b-0">
                  <td colSpan={showProject ? 7 : 6}>
                    <ProcessingPanel
                      video={v}
                      canEdit={canEdit}
                      onSeek={(seconds) => {
                        setPreviewId(v.id);
                        setSeek({ seconds, nonce: Date.now() });
                      }}
                    />
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={onPage} />
    </div>
  );
}
