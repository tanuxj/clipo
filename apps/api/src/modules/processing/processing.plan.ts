import type { PipelineStage } from '@clipo/shared-types';

/** Share of the overall progress bar each stage represents. Probing is quick; audio extraction is the bulk. */
export const STAGE_WEIGHTS: Record<PipelineStage, number> = { metadata: 20, audio: 80 };

export interface AudioChunkPlan {
  index: number;
  startSeconds: number;
  durationSeconds: number;
}

/**
 * Splits `durationSeconds` into consecutive chunks of at most `chunkSeconds`. Chunks never overlap or leave
 * gaps, and a tiny remainder is folded into the previous chunk instead of becoming a sliver that
 * transcription would handle badly. Offsets are exact so timestamps can be merged later.
 */
export function planAudioChunks(durationSeconds: number, chunkSeconds: number): AudioChunkPlan[] {
  if (!(durationSeconds > 0) || !(chunkSeconds > 0)) throw new Error('duration and chunk length must be positive');
  const total = Math.round(durationSeconds * 1000);
  const size = Math.round(chunkSeconds * 1000);
  const minTail = Math.min(10_000, Math.floor(size / 4));

  let count = Math.max(1, Math.ceil(total / size));
  if (count > 1) {
    const tail = total - (count - 1) * size;
    if (tail < minTail) count -= 1;
  }
  const chunks: AudioChunkPlan[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * size;
    const end = i === count - 1 ? total : start + size;
    chunks.push({ index: i, startSeconds: start / 1000, durationSeconds: (end - start) / 1000 });
  }
  return chunks;
}

/** Exponential backoff: 15s, 30s, 60s ... capped at 10 minutes. `attempt` is the attempt that just failed (1-based). */
export function retryDelayMs(attempt: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, attempt - 1), 600_000);
}

/** Overall percentage from per-stage state. */
export function overallProgress(stages: { stage: PipelineStage; status: string; progress: number }[]): number {
  let total = 0;
  for (const s of stages) {
    const weight = STAGE_WEIGHTS[s.stage];
    total += weight * (s.status === 'COMPLETED' ? 1 : s.progress / 100);
  }
  return Math.max(0, Math.min(100, Math.round(total)));
}
