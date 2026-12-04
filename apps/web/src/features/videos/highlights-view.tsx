'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { hasRoleAtLeast, type HighlightDto, type HighlightsDto, type HighlightsSummaryDto, type HighlightStatus } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api-client';
import { formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';
import { CreateClipPanel } from '@/features/clips/create-clip-panel';

function useHighlights(videoId: string) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['highlights', ws?.id, videoId],
    queryFn: () => apiRequest<HighlightsDto>(`/workspaces/${ws!.id}/videos/${videoId}/highlights`),
  });
}

function useSetStatus(videoId: string) {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: HighlightStatus }) =>
      apiRequest<HighlightDto>(`/workspaces/${ws!.id}/videos/${videoId}/highlights/${id}`, { method: 'PATCH', body: { status } }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['highlights', ws?.id, videoId] });
      void client.invalidateQueries({ queryKey: ['processing'] });
    },
  });
}

const CATEGORY_LABEL: Record<string, string> = {
  hook: 'Hook',
  educational: 'Educational',
  opinion: 'Opinion',
  funny: 'Funny',
  emotional: 'Emotional',
  takeaway: 'Takeaway',
  story: 'Story',
  other: 'Other',
};

const DIMENSION_LABEL: Record<string, string> = {
  hook: 'Hook strength',
  emotion: 'Emotional impact',
  information: 'Information value',
  context: 'Context completeness',
  storytelling: 'Storytelling',
  clarity: 'Standalone clarity',
  visual: 'Visual engagement',
  payoff: 'Ending / payoff',
};

const scoreTone = (score: number) => (score >= 75 ? 'bg-success/15 text-success' : score >= 50 ? 'bg-accent/50 text-foreground' : 'bg-muted text-muted-foreground');

function Summary({ s }: { s: HighlightsSummaryDto }) {
  const bits = [
    `${s.candidateCount} highlight${s.candidateCount === 1 ? '' : 's'}`,
    s.selectedCount ? `${s.selectedCount} selected` : null,
    `scoring ${s.scoringVersion}`,
  ].filter(Boolean);
  return (
    <p className="text-xs text-muted-foreground" data-testid="highlights-summary">
      {bits.join(' · ')}
    </p>
  );
}

/** One candidate: the score, why it scored that way, and the transcript words it was found in. All model text is shown as plain text. */
function HighlightCard({ h, videoId, canEdit, busy, onSeek, onStatus }: { h: HighlightDto; videoId: string; canEdit: boolean; busy: boolean; onSeek?: (s: number) => void; onStatus: (status: HighlightStatus) => void }) {
  const [open, setOpen] = useState(false);
  const [clipping, setClipping] = useState(false);
  return (
    <li
      className={cn('rounded-md border bg-surface p-4', h.status === 'SELECTED' ? 'border-primary' : 'border-line', h.status === 'DISMISSED' && 'opacity-60')}
      data-testid="highlight-card"
      data-status={h.status}
      data-rank={h.rank}
    >
      <div className="flex items-start gap-3">
        <div className={cn('flex h-12 w-12 shrink-0 flex-col items-center justify-center rounded-md tabular-nums', scoreTone(h.score))} title="A prioritisation aid, not a prediction of performance" data-testid="highlight-score">
          <span className="text-base font-semibold leading-none">{Math.round(h.score)}</span>
          <span className="label mt-0.5 text-[0.6rem]">score</span>
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-medium" data-testid="highlight-title">{h.title}</h4>
            <span className="label rounded-full bg-muted px-2 py-0.5">{CATEGORY_LABEL[h.category] ?? h.category}</span>
            {h.status === 'SELECTED' && <span className="label rounded-full bg-primary/15 px-2 py-0.5 text-primary">Selected</span>}
          </div>
          <p className="text-sm italic text-muted-foreground">&ldquo;{h.hook}&rdquo;</p>
          <p className="text-sm">{h.summary}</p>
          <p className="label tabular-nums text-muted-foreground">
            <button type="button" className="underline underline-offset-4 hover:no-underline" onClick={() => onSeek?.(h.startSeconds)} disabled={!onSeek} data-testid="highlight-time">
              {formatDuration(h.startSeconds)}&ndash;{formatDuration(h.endSeconds)}
            </button>
            <span className="ml-2">{Math.round(h.durationSeconds)} s</span>
          </p>
        </div>
      </div>

      <blockquote className="mt-3 border-l-2 border-line pl-3 text-xs text-muted-foreground" data-testid="highlight-excerpt">
        {h.excerpt}
      </blockquote>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {canEdit && h.status !== 'SELECTED' && (
          <Button size="sm" disabled={busy} onClick={() => onStatus('SELECTED')} data-testid="highlight-select">
            Select
          </Button>
        )}
        {canEdit && h.status === 'SELECTED' && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onStatus('SUGGESTED')}>
            Unselect
          </Button>
        )}
        {canEdit && h.status !== 'DISMISSED' && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStatus('DISMISSED')} data-testid="highlight-dismiss">
            Dismiss
          </Button>
        )}
        {canEdit && h.status === 'DISMISSED' && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStatus('SUGGESTED')}>
            Restore
          </Button>
        )}
        {canEdit && h.status !== 'DISMISSED' && (
          <Button size="sm" variant="outline" onClick={() => setClipping((v) => !v)} aria-expanded={clipping} data-testid="highlight-create-clip">
            Create clip
          </Button>
        )}
        <Button size="sm" variant="link" onClick={() => setOpen((v) => !v)} aria-expanded={open} data-testid="highlight-why">
          {open ? 'Hide score details' : 'Why this score?'}
        </Button>
      </div>

      {clipping && <CreateClipPanel videoId={videoId} highlightId={h.id} onClose={() => setClipping(false)} />}

      {open && (
        <dl className="mt-3 grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2" data-testid="highlight-dimensions">
          {h.dimensions.map((d) => (
            <div key={d.dimension} data-dimension={d.dimension}>
              <dt className="flex justify-between gap-2">
                <span className="label">{DIMENSION_LABEL[d.dimension] ?? d.dimension}</span>
                <span className="tabular-nums text-muted-foreground">{d.score === null ? 'not scored' : `${d.score}/10`} · {d.weight}%</span>
              </dt>
              <dd className="text-muted-foreground">{d.score === null ? 'No picture information was available.' : d.reason}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  );
}

/** The ranked highlight candidates of one video, with their explainable scores. */
export function HighlightsView({ videoId, summary, onSeek }: { videoId: string; summary: HighlightsSummaryDto; onSeek?: (seconds: number) => void }) {
  const ws = useActiveWorkspace();
  const canEdit = ws ? hasRoleAtLeast(ws.role, 'EDITOR') : false;
  const query = useHighlights(videoId);
  const set = useSetStatus(videoId);
  const [sort, setSort] = useState<'score' | 'time'>('score');

  const items = [...(query.data?.highlights ?? [])].sort((a, b) => (sort === 'time' ? a.startSeconds - b.startSeconds : a.rank - b.rank));

  return (
    <section aria-label="Highlights" className="space-y-3" data-testid="highlights">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h3 className="label">Highlights</h3>
          <Summary s={summary} />
        </div>
        {items.length > 1 && (
          <div className="flex gap-1" role="group" aria-label="Sort highlights">
            <Button size="sm" variant={sort === 'score' ? 'ink' : 'outline'} onClick={() => setSort('score')}>By score</Button>
            <Button size="sm" variant={sort === 'time' ? 'ink' : 'outline'} onClick={() => setSort('time')}>In order</Button>
          </div>
        )}
      </div>
      {summary.note && (
        <p className="rounded-md border border-line bg-muted/50 p-3 text-sm" data-testid="highlights-note">
          {summary.note}
        </p>
      )}
      {query.isPending && <p className="text-sm text-muted-foreground">Loading highlights…</p>}
      {query.isError && <p role="alert" className="text-sm text-destructive">Could not load the highlights.</p>}
      {set.isError && <p role="alert" className="text-sm text-destructive">Could not update that highlight. Try again.</p>}
      {items.length > 0 && (
        <ol className="space-y-3" data-testid="highlight-list">
          {items.map((h) => (
            <HighlightCard key={h.id} h={h} videoId={videoId} canEdit={canEdit} busy={set.isPending} onSeek={onSeek} onStatus={(status) => set.mutate({ id: h.id, status })} />
          ))}
        </ol>
      )}
    </section>
  );
}
