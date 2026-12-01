import type { PipelineStage } from '@clipo/shared-types';

/**
 * Share of the overall progress bar each stage represents. Which stages exist depends on configuration
 * (transcription can be off), so the weights always add up to 100 for the stages that will actually run.
 */
export function stageWeights(transcription: boolean): Partial<Record<PipelineStage, number>> {
  return transcription ? { metadata: 10, audio: 30, transcription: 60 } : { metadata: 20, audio: 80 };
}

export function activeStages(transcription: boolean): PipelineStage[] {
  return Object.keys(stageWeights(transcription)) as PipelineStage[];
}

export interface AudioChunkPlan {
  index: number;
  /** Where the extracted audio begins, including the lead-in overlap. */
  startSeconds: number;
  durationSeconds: number;
  /** The part of the video this chunk is responsible for. Owned ranges tile the video exactly. */
  ownedStartSeconds: number;
  ownedEndSeconds: number;
}

/**
 * Splits `durationSeconds` into chunks of at most `chunkSeconds`, with `overlapSeconds` of extra audio on
 * both sides of every internal boundary.
 *
 * Why overlap: a boundary can fall in the middle of a word. With padding, that word is complete in both
 * neighbouring chunks, and the merge gives it to the chunk whose OWNED range contains its midpoint, so it
 * appears exactly once and never truncated. Owned ranges tile [0, duration) with no gap or overlap.
 * A tiny remainder is folded into the previous chunk instead of becoming a sliver.
 */
export function planAudioChunks(durationSeconds: number, chunkSeconds: number, overlapSeconds = 0): AudioChunkPlan[] {
  if (!(durationSeconds > 0) || !(chunkSeconds > 0)) throw new Error('duration and chunk length must be positive');
  if (!(overlapSeconds >= 0)) throw new Error('overlap must not be negative');
  const total = Math.round(durationSeconds * 1000);
  const size = Math.round(chunkSeconds * 1000);
  const pad = Math.round(overlapSeconds * 1000);
  const minTail = Math.min(10_000, Math.floor(size / 4));

  let count = Math.max(1, Math.ceil(total / size));
  if (count > 1) {
    const tail = total - (count - 1) * size;
    if (tail < minTail) count -= 1;
  }
  const chunks: AudioChunkPlan[] = [];
  for (let i = 0; i < count; i++) {
    const ownedStart = i * size;
    const ownedEnd = i === count - 1 ? total : ownedStart + size;
    const start = Math.max(0, ownedStart - pad);
    const end = Math.min(total, ownedEnd + pad);
    chunks.push({
      index: i,
      startSeconds: start / 1000,
      durationSeconds: (end - start) / 1000,
      ownedStartSeconds: ownedStart / 1000,
      ownedEndSeconds: ownedEnd / 1000,
    });
  }
  return chunks;
}

/** Exponential backoff: 15s, 30s, 60s ... capped at 10 minutes. `attempt` is the attempt that just failed (1-based). */
export function retryDelayMs(attempt: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, attempt - 1), 600_000);
}

/** Overall percentage from per-stage state, normalised to the stages that run. */
export function overallProgress(
  stages: { stage: PipelineStage; status: string; progress: number }[],
  transcription: boolean,
): number {
  const weights = stageWeights(transcription);
  let total = 0;
  for (const s of stages) {
    const weight = weights[s.stage] ?? 0;
    total += weight * (s.status === 'COMPLETED' ? 1 : s.progress / 100);
  }
  return Math.max(0, Math.min(100, Math.round(total)));
}
