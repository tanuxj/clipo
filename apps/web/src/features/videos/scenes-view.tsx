'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import type { FrameDto, ScenesDto, ScenesSummaryDto } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api-client';
import { formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';

const PAGE = 60;

function useScenes(videoId: string) {
  const ws = useActiveWorkspace();
  return useInfiniteQuery({
    queryKey: ['scenes', ws?.id, videoId],
    queryFn: ({ pageParam }) => apiRequest<ScenesDto>(`/workspaces/${ws!.id}/videos/${videoId}/scenes?offset=${pageParam}&limit=${PAGE}`),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextOffset ?? undefined,
    // The thumbnail URLs are short-lived signed links; refetch before they lapse rather than show broken images.
    staleTime: 10 * 60_000,
    gcTime: 10 * 60_000,
  });
}

const CONTENT_LABEL: Record<string, string> = {
  talking_head: 'Talking head',
  screen_share: 'Screen share',
  slides: 'Slides',
  whiteboard: 'Whiteboard',
  product: 'Product',
  b_roll: 'B-roll',
  text_graphic: 'Text graphic',
  other: 'Other',
};

const CROP_STYLE: Record<string, string> = {
  good: 'bg-success/15 text-success',
  risky: 'bg-accent/50 text-foreground',
  poor: 'bg-destructive/15 text-destructive',
};

function Summary({ s }: { s: ScenesSummaryDto }) {
  const bits = [
    `${s.sceneCount} scene${s.sceneCount === 1 ? '' : 's'}`,
    `${s.frameCount} frame${s.frameCount === 1 ? '' : 's'}`,
    s.framesWithFaces ? `${s.framesWithFaces} with faces` : null,
    s.selectedCount ? `${s.analyzedCount} of ${s.selectedCount} analysed` : null,
  ].filter(Boolean);
  return (
    <p className="text-xs text-muted-foreground" data-testid="scenes-summary">
      {bits.join(' · ')}
    </p>
  );
}

/** One extracted frame: the picture, face candidates drawn over it, and what a vision model said (if it looked). */
function FrameCard({ frame, sceneStart, sceneEnd, onSeek }: { frame: FrameDto; sceneStart: number; sceneEnd: number; onSeek?: (s: number) => void }) {
  const a = frame.analysis;
  return (
    <figure className="w-44 shrink-0" data-testid="frame-card" data-selected={frame.selected} data-analysed={Boolean(a)}>
      <button
        type="button"
        onClick={() => onSeek?.(frame.timestamp)}
        disabled={!onSeek}
        className="relative block w-full overflow-hidden rounded-md border border-line bg-ink"
        aria-label={`Play from ${formatDuration(frame.timestamp)}`}
      >
        {/* A plain <img>: the URL is a short-lived signed link the Next image optimiser cannot fetch. */}
        <img src={frame.url} alt={`Frame at ${formatDuration(frame.timestamp)}`} loading="lazy" width={frame.width} height={frame.height} className="aspect-video w-full object-cover" />
        {frame.faces.map((f, i) => (
          <span
            key={i}
            aria-hidden
            data-testid="face-box"
            className="pointer-events-none absolute rounded-sm border-2 border-accent"
            style={{ left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%` }}
          />
        ))}
      </button>
      <figcaption className="mt-1.5 space-y-1">
        <p className="label tabular-nums text-muted-foreground">
          {formatDuration(frame.timestamp)}
          <span className="ml-1 whitespace-nowrap normal-case">
            · scene {formatDuration(sceneStart)}&ndash;{formatDuration(sceneEnd)}
          </span>
        </p>
        <div className="flex flex-wrap gap-1">
          {frame.faces.length > 0 && <span className="label rounded-full bg-muted px-2 py-0.5">{frame.faces.length} face{frame.faces.length === 1 ? '' : 's'}</span>}
          {a && <span className="label rounded-full bg-muted px-2 py-0.5">{CONTENT_LABEL[a.contentType] ?? a.contentType}</span>}
          {a && <span className={cn('label rounded-full px-2 py-0.5', CROP_STYLE[a.verticalCrop])} title={a.verticalCropReason}>9:16 {a.verticalCrop}</span>}
          {frame.selected && !a && !frame.analysisError && <span className="label rounded-full border border-line px-2 py-0.5">queued for analysis</span>}
        </div>
        {/* Model text is shown as plain text: React escapes it, so markup in a picture's caption cannot run. */}
        {a && <p className="text-xs text-muted-foreground">{a.subject}</p>}
        {frame.analysisError && <p className="text-xs text-muted-foreground">Could not analyse: {frame.analysisError}</p>}
      </figcaption>
    </figure>
  );
}

/** The scenes of one video with their frames. Frames load lazily and scenes in pages. */
export function ScenesView({ videoId, summary, onSeek }: { videoId: string; summary: ScenesSummaryDto; onSeek?: (seconds: number) => void }) {
  const query = useScenes(videoId);
  const scenes = query.data?.pages.flatMap((p) => p.scenes) ?? [];
  const withFrames = scenes.filter((s) => s.frames.length > 0);

  return (
    <section aria-label="Scenes" className="space-y-3" data-testid="scenes">
      <div>
        <h3 className="label">Scenes</h3>
        <Summary s={summary} />
      </div>
      {query.isPending && <p className="text-sm text-muted-foreground">Loading scenes…</p>}
      {query.isError && <p role="alert" className="text-sm text-destructive">Could not load the scenes.</p>}
      {withFrames.length > 0 && (
        <div className="flex gap-3 overflow-x-auto pb-2" data-testid="scene-frames">
          {withFrames.flatMap((scene) =>
            scene.frames.map((f) => <FrameCard key={f.id} frame={f} sceneStart={scene.start} sceneEnd={scene.end} onSeek={onSeek} />),
          )}
        </div>
      )}
      {query.hasNextPage && (
        <Button size="sm" variant="outline" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage ? 'Loading…' : 'Load more scenes'}
        </Button>
      )}
    </section>
  );
}
