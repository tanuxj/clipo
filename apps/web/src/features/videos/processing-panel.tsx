'use client';

import type { PipelineStage, ProcessingStageDto, SourceVideoDto } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { ProgressBar } from '@/components/ui/progress-bar';
import { StatusBadge } from '@/components/ui/status-badge';
import { ApiError } from '@/lib/api-client';
import { formatBytes, formatDateTime, formatDuration } from '@/lib/format';
import { HighlightsView } from './highlights-view';
import { ScenesView } from './scenes-view';
import { TranscriptView } from './transcript-view';
import { isActive, useCancelProcessing, useProcessing, useRetryProcessing } from './use-videos';

const STAGE_LABEL: Record<PipelineStage, string> = {
  metadata: 'Inspect video',
  audio: 'Extract audio',
  transcription: 'Transcribe speech',
  scenes: 'Find scenes',
  'visual-analysis': 'Analyse frames',
  highlights: 'Find highlights',
};

/** Compact status for a table row: badge, live progress, and the one-line reason when something failed. */
export function ProcessingCell({ video }: { video: SourceVideoDto }) {
  if (video.status !== 'UPLOADED') return <span className="text-muted-foreground">-</span>;
  const status = video.processingStatus;
  return (
    <div className="min-w-[120px] space-y-1.5" data-testid="processing-cell" data-status={status}>
      <StatusBadge status={status} />
      {isActive(status) && (
        <div className="flex items-center gap-2">
          <ProgressBar value={video.processingProgress} max={100} />
          <span className="label tabular-nums text-muted-foreground">{video.processingProgress}%</span>
        </div>
      )}
      {status === 'FAILED' && video.processingError && (
        <p className="max-w-[240px] text-xs text-muted-foreground" title={video.processingError.message}>
          {video.processingError.message}
        </p>
      )}
    </div>
  );
}

function StageRow({ stage }: { stage: ProcessingStageDto }) {
  return (
    <li className="space-y-1.5 py-3" data-testid={`stage-${stage.stage}`} data-status={stage.status}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">{STAGE_LABEL[stage.stage]}</span>
        <div className="flex items-center gap-2">
          {stage.attempt > 1 && (
            <span className="label text-muted-foreground">
              attempt {stage.attempt}/{stage.maxAttempts}
            </span>
          )}
          <StatusBadge status={stage.status} />
        </div>
      </div>
      {(stage.status === 'PROCESSING' || stage.status === 'RETRYING') && <ProgressBar value={stage.progress} max={100} />}
      {stage.error && stage.status !== 'COMPLETED' && <p className="text-xs text-muted-foreground">{stage.error.message}</p>}
    </li>
  );
}

/** Everything the pipeline knows about one video. Polls while it is running, so progress is live. */
export function ProcessingPanel({ video, canEdit, onSeek }: { video: SourceVideoDto; canEdit: boolean; onSeek?: (seconds: number) => void }) {
  const { data, isPending, isError } = useProcessing(video.id);
  const cancel = useCancelProcessing();
  const retry = useRetryProcessing();
  const failure = (cancel.error ?? retry.error) as Error | null;

  if (isPending) return <p className="p-4 text-sm text-muted-foreground">Loading processing details…</p>;
  if (isError || !data) return <p role="alert" className="p-4 text-sm text-destructive">Could not load processing details.</p>;

  const meta = data.metadata;
  const canRetry = canEdit && (data.status === 'FAILED' || data.status === 'CANCELLED' || data.status === 'NOT_STARTED');
  const canCancel = canEdit && isActive(data.status);

  return (
    <div className="grid gap-6 p-4 md:grid-cols-2" data-testid="processing-panel" data-status={data.status}>
      <section aria-label="Pipeline stages">
        <div className="flex items-center justify-between">
          <h3 className="label">Pipeline</h3>
          <span className="label tabular-nums text-muted-foreground">{data.progress}%</span>
        </div>
        <ul className="mt-1 divide-y divide-line">
          {data.stages.map((s) => (
            <StageRow key={s.stage} stage={s} />
          ))}
        </ul>

        {data.status === 'FAILED' && data.error && (
          <div role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
            <p className="font-medium">{data.error.message}</p>
            <p className="label mt-1 text-muted-foreground">{data.error.code}</p>
          </div>
        )}
        {failure && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {failure instanceof ApiError ? failure.message : 'That did not work. Try again.'}
          </p>
        )}

        <div className="mt-3 flex gap-2">
          {canRetry && (
            <Button size="sm" onClick={() => retry.mutate(video.id)} disabled={retry.isPending}>
              {retry.isPending ? 'Starting…' : data.status === 'NOT_STARTED' ? 'Start processing' : 'Retry'}
            </Button>
          )}
          {canCancel && (
            <Button size="sm" variant="outline" onClick={() => cancel.mutate(video.id)} disabled={cancel.isPending}>
              {cancel.isPending ? 'Cancelling…' : 'Cancel'}
            </Button>
          )}
        </div>
      </section>

      <section aria-label="Video details">
        <h3 className="label">Details</h3>
        {meta ? (
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm" data-testid="video-metadata">
            <dt className="text-muted-foreground">Duration</dt>
            <dd>{formatDuration(meta.durationSeconds)}</dd>
            {meta.width && meta.height && (
              <>
                <dt className="text-muted-foreground">Resolution</dt>
                <dd>
                  {meta.width}×{meta.height}
                  {meta.frameRate ? ` · ${Number(meta.frameRate.toFixed(2))} fps` : ''}
                  {meta.rotation ? ` · rotated ${meta.rotation}°` : ''}
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Video</dt>
            <dd>{meta.videoCodec ?? '-'}</dd>
            <dt className="text-muted-foreground">Audio</dt>
            <dd>
              {meta.hasAudio
                ? `${meta.audioCodec ?? '?'} · ${meta.audioChannels === 1 ? 'mono' : meta.audioChannels === 2 ? 'stereo' : `${meta.audioChannels} ch`}${meta.audioSampleRate ? ` · ${(meta.audioSampleRate / 1000).toFixed(1)} kHz` : ''}`
                : 'No audio track'}
            </dd>
            {meta.bitrate && (
              <>
                <dt className="text-muted-foreground">Bitrate</dt>
                <dd>{(meta.bitrate / 1_000_000).toFixed(1)} Mb/s</dd>
              </>
            )}
            {data.audio.length > 0 && (
              <>
                <dt className="text-muted-foreground">Extracted audio</dt>
                <dd data-testid="audio-summary">
                  {data.audio.length} chunk{data.audio.length === 1 ? '' : 's'} · {formatBytes(data.audio.reduce((n, a) => n + a.sizeBytes, 0))} ·{' '}
                  {data.audio[0]!.format.toUpperCase()}
                </dd>
              </>
            )}
          </dl>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">Details appear once the video has been inspected.</p>
        )}

        {data.events.length > 0 && (
          <>
            <h3 className="label mt-5">Activity</h3>
            <ol className="mt-2 max-h-40 space-y-1 overflow-y-auto text-xs text-muted-foreground" data-testid="processing-events">
              {[...data.events].reverse().map((e) => (
                <li key={e.id}>
                  <span className="tabular-nums">{formatDateTime(e.createdAt)}</span> · {e.message}
                </li>
              ))}
            </ol>
          </>
        )}
      </section>

      {data.highlights && (
        <div className="md:col-span-2">
          <HighlightsView videoId={video.id} summary={data.highlights} onSeek={onSeek} />
        </div>
      )}
      {data.transcript && (
        <div className="md:col-span-2">
          <TranscriptView videoId={video.id} summary={data.transcript} onSeek={onSeek} />
        </div>
      )}
      {data.scenes && (
        <div className="md:col-span-2">
          <ScenesView videoId={video.id} summary={data.scenes} onSeek={onSeek} />
        </div>
      )}
    </div>
  );
}
