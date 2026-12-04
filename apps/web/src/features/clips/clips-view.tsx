'use client';

import { useState } from 'react';
import { hasRoleAtLeast, type ClipDto } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { ConfirmButton } from '@/components/ui/confirm-button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Pager } from '@/components/ui/pager';
import { ProgressBar } from '@/components/ui/progress-bar';
import { StatusBadge } from '@/components/ui/status-badge';
import { ApiError } from '@/lib/api-client';
import { env } from '@/lib/env';
import { formatBytes, formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';
import { downloadClip, useCancelClip, useClips, useClipUrl, useDeleteClip, useRenderClip, useUpdateClip } from './use-clips';
import { ASPECT_LABEL, LookControls, PRESET_LABEL, type Look } from './look-controls';

const ACTIVE = new Set(['QUEUED', 'PROCESSING', 'RETRYING']);

const WARNING_TEXT: Record<string, string> = {
  no_face_data: 'No face information for this part, so the picture is centred. Use Edit to choose the crop.',
  faces_spread: 'People are far apart, so the whole picture is shown over a blurred background.',
  no_captions_available: 'There is no transcript for this part, so the clip has no captions.',
};

const ASPECT_CLASS = { '9:16': 'aspect-[9/16] max-h-[28rem]', '1:1': 'aspect-square max-h-[24rem]', '16:9': 'aspect-video' } as const;

function Preview({ clip }: { clip: ClipDto }) {
  const url = useClipUrl(clip.id, true, clip.updatedAt);
  const [failed, setFailed] = useState(false);
  return (
    <div className="space-y-2">
      {url.isPending && <p className="text-sm text-muted-foreground">Loading preview…</p>}
      {url.isError && <p role="alert" className="text-sm text-destructive">Could not load the preview.</p>}
      {url.data && (
        <video
          key={url.data.url}
          src={url.data.url}
          controls
          preload="metadata"
          className={cn('mx-auto w-full rounded-md bg-ink', ASPECT_CLASS[clip.aspect])}
          onError={() => setFailed(true)}
          data-testid="clip-player"
        />
      )}
      {failed && <p role="alert" className="text-sm text-destructive">Your browser cannot play this file. Download it instead.</p>}
    </div>
  );
}

function Editor({ clip, onDone }: { clip: ClipDto; onDone: () => void }) {
  const update = useUpdateClip();
  const [title, setTitle] = useState(clip.title);
  const [look, setLook] = useState<Look>({ aspect: clip.aspect, fit: clip.fit, captions: clip.captions });
  const [manual, setManual] = useState(clip.centerX !== null);
  const [centerX, setCenterX] = useState(clip.centerX ?? 0.5);
  const [cues, setCues] = useState(clip.cues.map((c) => ({ start: c.start, end: c.end, text: c.text })));
  const error = update.error instanceof ApiError ? update.error.message : update.isError ? 'Could not save the changes.' : null;

  const save = (render: boolean) =>
    update.mutate(
      { id: clip.id, render, changes: { title, ...look, centerX: look.fit === 'fill' && manual ? centerX : null, cues } },
      { onSuccess: onDone },
    );

  return (
    <div className="space-y-4 rounded-md border border-line bg-muted/40 p-3" data-testid="clip-editor">
      <label className="block space-y-1 text-sm">
        <span className="label">Title</span>
        <Input value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} data-testid="clip-title-input" />
      </label>
      <LookControls look={look} onChange={setLook} idPrefix={`edit-${clip.id}`} />
      {look.fit === 'fill' && look.aspect !== '16:9' && (
        <div className="space-y-1 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} data-testid="clip-manual-crop" />
            <span>Choose the crop position myself</span>
          </label>
          {manual && (
            <input type="range" min={0} max={1} step={0.01} value={centerX} onChange={(e) => setCenterX(Number(e.target.value))} className="w-full" aria-label="Crop position, left to right" data-testid="clip-center" />
          )}
        </div>
      )}
      {look.captions.enabled && (
        <div className="space-y-2">
          <h4 className="label">Caption text</h4>
          {cues.length === 0 && <p className="text-sm text-muted-foreground">No captions for this clip.</p>}
          <ol className="max-h-72 space-y-2 overflow-y-auto pr-1" data-testid="cue-list">
            {cues.map((c, i) => (
              <li key={`${c.start}-${i}`} className="flex items-center gap-2">
                <span className="label w-24 shrink-0 tabular-nums text-muted-foreground">{formatDuration(c.start)}&ndash;{formatDuration(c.end)}</span>
                <Input value={c.text} maxLength={200} onChange={(e) => setCues(cues.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))} aria-label={`Caption ${i + 1}`} className="h-9" data-testid="cue-input" />
              </li>
            ))}
          </ol>
          <p className="text-xs text-muted-foreground">Editing text never re-runs transcription. Clear a line to remove it.</p>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-destructive" data-testid="clip-edit-error">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={update.isPending} onClick={() => save(true)} data-testid="clip-save-render">Save and re-render</Button>
        <Button size="sm" variant="outline" disabled={update.isPending} onClick={() => save(false)} data-testid="clip-save">Save only</Button>
        <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}

function ClipCard({ clip, canEdit }: { clip: ClipDto; canEdit: boolean }) {
  const ws = useActiveWorkspace();
  const [panel, setPanel] = useState<'none' | 'preview' | 'edit'>('none');
  const render = useRenderClip();
  const cancel = useCancelClip();
  const del = useDeleteClip();
  const active = ACTIVE.has(clip.status);
  const hasFile = clip.output !== null;

  const exportHref = (format: 'srt' | 'vtt') => `${env.NEXT_PUBLIC_API_URL}/workspaces/${ws?.id}/clips/${clip.id}/captions/export?format=${format}`;

  return (
    <li className="space-y-3 rounded-lg border border-line bg-surface p-4" data-testid="clip-card" data-status={clip.status} data-clip-id={clip.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate font-medium" data-testid="clip-title">{clip.title}</h3>
          <p className="label tabular-nums text-muted-foreground">
            {formatDuration(clip.startSeconds)}&ndash;{formatDuration(clip.endSeconds)} · {Math.round(clip.durationSeconds)} s · {ASPECT_LABEL[clip.aspect]}
            {clip.captions.enabled ? ` · ${PRESET_LABEL[clip.captions.preset]} captions` : ' · no captions'}
            {clip.output ? ` · ${formatBytes(clip.output.sizeBytes)}` : ''}
          </p>
        </div>
        <StatusBadge status={clip.status === 'DRAFT' ? 'NOT_STARTED' : clip.status} />
      </div>

      {active && (
        <div className="space-y-1">
          <ProgressBar value={clip.progress} max={100} />
          <p className="label text-muted-foreground" data-testid="clip-progress">
            {clip.status === 'QUEUED' ? 'Waiting for a renderer' : clip.status === 'RETRYING' ? 'Retrying after a problem' : `Rendering ${clip.progress}%`}
          </p>
        </div>
      )}
      {clip.status === 'FAILED' && clip.error && (
        <p role="alert" className="text-sm text-destructive" data-testid="clip-error">
          {clip.error.message}
          {hasFile ? ' The previous version of this clip is still available.' : ''}
        </p>
      )}
      {clip.warnings.map((w) => (
        <p key={w} className="rounded-md bg-muted/60 p-2 text-xs text-muted-foreground" data-testid="clip-warning">{WARNING_TEXT[w] ?? w}</p>
      ))}

      <div className="flex flex-wrap gap-2">
        {hasFile && (
          <Button size="sm" variant={panel === 'preview' ? 'ink' : 'default'} onClick={() => setPanel(panel === 'preview' ? 'none' : 'preview')} data-testid="clip-preview">
            {panel === 'preview' ? 'Hide preview' : 'Preview'}
          </Button>
        )}
        {hasFile && ws && (
          <Button size="sm" variant="outline" onClick={() => void downloadClip(ws.id, clip.id)} data-testid="clip-download">Download MP4</Button>
        )}
        {clip.cues.length > 0 && (
          <>
            <Button asChild size="sm" variant="ghost"><a href={exportHref('srt')} data-testid="clip-srt">SRT</a></Button>
            <Button asChild size="sm" variant="ghost"><a href={exportHref('vtt')} data-testid="clip-vtt">VTT</a></Button>
          </>
        )}
        {canEdit && !active && (
          <Button size="sm" variant="outline" onClick={() => setPanel(panel === 'edit' ? 'none' : 'edit')} data-testid="clip-edit">Edit</Button>
        )}
        {canEdit && !active && (clip.status === 'FAILED' || clip.status === 'CANCELLED' || clip.status === 'DRAFT') && (
          <Button size="sm" disabled={render.isPending} onClick={() => render.mutate(clip.id)} data-testid="clip-render">
            {clip.status === 'DRAFT' ? 'Render' : 'Try again'}
          </Button>
        )}
        {canEdit && !active && clip.status === 'COMPLETED' && (
          <Button size="sm" variant="ghost" disabled={render.isPending} onClick={() => render.mutate(clip.id)} data-testid="clip-rerender">Re-render</Button>
        )}
        {canEdit && active && (
          <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate(clip.id)} data-testid="clip-cancel">Cancel render</Button>
        )}
        {canEdit && (
          <ConfirmButton size="sm" variant="ghost" confirmLabel="Delete clip?" onConfirm={() => del.mutate(clip.id)} data-testid="clip-delete">Delete</ConfirmButton>
        )}
      </div>
      {(render.isError || cancel.isError || del.isError) && (
        <p role="alert" className="text-sm text-destructive">
          {[render.error, cancel.error, del.error].find((e) => e instanceof ApiError)?.message ?? 'That did not work. Try again.'}
        </p>
      )}

      {panel === 'preview' && hasFile && <Preview clip={clip} />}
      {panel === 'edit' && canEdit && <Editor clip={clip} onDone={() => setPanel('none')} />}
    </li>
  );
}

/** The workspace's clips: render status, preview, download, caption export and editing. */
export function ClipsView({ videoId }: { videoId?: string }) {
  const ws = useActiveWorkspace();
  const canEdit = ws ? hasRoleAtLeast(ws.role, 'EDITOR') : false;
  const [page, setPage] = useState(1);
  const query = useClips({ page, videoId });

  if (query.isPending) return <p className="text-sm text-muted-foreground">Loading clips…</p>;
  if (query.isError) return <p role="alert" className="text-sm text-destructive">Could not load your clips.</p>;
  const { items, total, pageSize } = query.data;
  if (total === 0) {
    return (
      <EmptyState
        title="No clips yet"
        description="Open a processed video, pick a highlight and choose Create clip. Finished clips appear here with a preview, download and caption exports."
      />
    );
  }
  return (
    <div className="space-y-4" data-testid="clips-list">
      <ul className="grid gap-4 lg:grid-cols-2">
        {items.map((c) => (
          <ClipCard key={c.id} clip={c} canEdit={canEdit} />
        ))}
      </ul>
      <Pager page={page} pageSize={pageSize} total={total} onPage={setPage} />
    </div>
  );
}
