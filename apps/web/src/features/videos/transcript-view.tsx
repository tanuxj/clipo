'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import type { TranscriptDto, TranscriptSummaryDto } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api-client';
import { env } from '@/lib/env';
import { formatDuration } from '@/lib/format';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';

const PAGE = 100;

function useTranscript(videoId: string, enabled: boolean) {
  const ws = useActiveWorkspace();
  return useInfiniteQuery({
    queryKey: ['transcript', ws?.id, videoId],
    queryFn: ({ pageParam }) =>
      apiRequest<TranscriptDto>(`/workspaces/${ws!.id}/videos/${videoId}/transcript?offset=${pageParam}&limit=${PAGE}`),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextOffset ?? undefined,
    enabled: Boolean(ws) && enabled,
    // A finished transcript never changes under the viewer.
    staleTime: 5 * 60_000,
  });
}

/** "eng" / "en" -> "English" when the browser knows it; otherwise the code itself, never a guess. */
export function languageName(code: string | null): string | null {
  if (!code) return null;
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
    return name && name.toLowerCase() !== code.toLowerCase() ? name : code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

function exportHref(workspaceId: string, videoId: string, format: 'txt' | 'srt' | 'vtt') {
  return `${env.NEXT_PUBLIC_API_URL}/workspaces/${workspaceId}/videos/${videoId}/transcript/export?format=${format}`;
}

function Summary({ s }: { s: TranscriptSummaryDto }) {
  const language = languageName(s.language);
  const bits = [
    language ? `${language}${s.languageProbability !== null && s.languageProbability < 0.6 ? ' (uncertain)' : ''}` : null,
    `${s.wordCount.toLocaleString()} words`,
    s.speakerLabels ? `${s.speakerCount} speaker${s.speakerCount === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  return <p className="text-xs text-muted-foreground" data-testid="transcript-summary">{bits.join(' · ')}</p>;
}

/**
 * The transcript of one video: summary, timestamped segments (click a time to jump the preview there),
 * and downloads. Segments load in pages, so a long video never renders thousands of rows at once.
 */
export function TranscriptView({
  videoId,
  summary,
  onSeek,
}: {
  videoId: string;
  summary: TranscriptSummaryDto;
  onSeek?: (seconds: number) => void;
}) {
  const ws = useActiveWorkspace();
  const query = useTranscript(videoId, true);
  const segments = query.data?.pages.flatMap((p) => p.segments) ?? [];

  return (
    <section aria-label="Transcript" className="space-y-3" data-testid="transcript">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="label">Transcript</h3>
          <Summary s={summary} />
        </div>
        {ws && summary.wordCount > 0 && (
          <div className="flex gap-1" aria-label="Download transcript">
            {(['txt', 'srt', 'vtt'] as const).map((f) => (
              <a
                key={f}
                href={exportHref(ws.id, videoId, f)}
                className="label rounded-full border border-line px-3 py-1.5 hover:bg-muted"
                data-testid={`export-${f}`}
              >
                {f}
              </a>
            ))}
          </div>
        )}
      </div>

      {summary.wordCount === 0 && (
        <p className="rounded-md border border-dashed border-line p-4 text-sm text-muted-foreground" data-testid="transcript-empty">
          No speech was detected in this video.
        </p>
      )}
      {query.isPending && summary.wordCount > 0 && <p className="text-sm text-muted-foreground">Loading transcript…</p>}
      {query.isError && <p role="alert" className="text-sm text-destructive">Could not load the transcript.</p>}

      {segments.length > 0 && (
        <ol className="max-h-80 space-y-2 overflow-y-auto rounded-md border border-line bg-surface p-3 text-sm" data-testid="transcript-segments">
          {segments.map((seg) => (
            <li key={seg.index} className="grid grid-cols-[auto_1fr] gap-x-3">
              <button
                type="button"
                onClick={() => onSeek?.(seg.start)}
                disabled={!onSeek}
                className="label tabular-nums text-muted-foreground underline-offset-4 hover:underline disabled:no-underline"
                aria-label={`Play from ${formatDuration(seg.start)}`}
              >
                {formatDuration(seg.start)}
              </button>
              <p>
                {seg.speaker && <span className="mr-2 font-medium">{seg.speaker}:</span>}
                {seg.text}
              </p>
            </li>
          ))}
        </ol>
      )}
      {query.hasNextPage && (
        <Button size="sm" variant="outline" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </Button>
      )}
    </section>
  );
}
