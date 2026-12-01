import type { TranscriptSegmentDto, TranscriptWordDto } from '@clipo/shared-types';

/**
 * Pure transcript logic (spec section 7, stage 4: chunk offsets, merging, no duplicated or missing words).
 * No I/O so every rule can be tested on small hand-made inputs.
 */

/** A word as a worker reports it: times are relative to the START OF ITS AUDIO CHUNK. */
export interface ChunkWord {
  t: string;
  s: number;
  e: number;
  c: number | null;
  k?: 'e';
  /** Provider's speaker id for this chunk only, e.g. "speaker_0". Not comparable across chunks. */
  sp?: string | null;
}

export interface ChunkPlan {
  index: number;
  startSeconds: number;
  durationSeconds: number;
  ownedStartSeconds: number;
  ownedEndSeconds: number;
}

export interface ChunkResult {
  plan: ChunkPlan;
  words: ChunkWord[];
}

export interface MergedWord extends TranscriptWordDto {
  /** Provider speaker id (chunk-local); only meaningful when the transcript has a single chunk. */
  sp: string | null;
}

/** Tolerance for words the provider places a hair past the end of the audio it was given. */
const EDGE_SECONDS = 1;

export class InvalidWordsError extends Error {}

/** Checks a worker's words before they are stored. Never "fixes" them: bad data is rejected, not invented around. */
export function validateChunkWords(words: ChunkWord[], audioDurationSeconds: number): void {
  let previousStart = -Infinity;
  for (const [i, w] of words.entries()) {
    if (typeof w.t !== 'string' || w.t.length === 0 || w.t.length > 200) throw new InvalidWordsError(`word ${i} has no usable text`);
    if (!Number.isFinite(w.s) || !Number.isFinite(w.e)) throw new InvalidWordsError(`word ${i} has no timestamps`);
    if (w.s < 0 || w.e < w.s) throw new InvalidWordsError(`word ${i} has an impossible time range`);
    if (w.e > audioDurationSeconds + EDGE_SECONDS) throw new InvalidWordsError(`word ${i} ends after the audio does`);
    if (w.s + 1e-6 < previousStart) throw new InvalidWordsError(`word ${i} is out of order`);
    previousStart = w.s;
    if (w.c !== null && !(w.c >= 0 && w.c <= 1)) throw new InvalidWordsError(`word ${i} has an invalid confidence`);
  }
}

/**
 * Combines per-chunk words into one ordered list on the original video's timeline.
 *
 * Each word's chunk-relative times are shifted by the chunk's true start. A chunk keeps only the words whose
 * MIDPOINT lies in the range it owns; the neighbouring chunk covers the same audio in its overlap and keeps
 * the rest. Owned ranges tile the video, so every word is kept exactly once, and a word cut by a boundary
 * is kept from the chunk where it is complete.
 */
export function mergeChunks(chunks: ChunkResult[]): MergedWord[] {
  const ordered = [...chunks].sort((a, b) => a.plan.index - b.plan.index);
  const merged: MergedWord[] = [];
  ordered.forEach((chunk, position) => {
    const isLast = position === ordered.length - 1;
    const { startSeconds, ownedStartSeconds, ownedEndSeconds } = chunk.plan;
    for (const w of chunk.words) {
      const s = round3(w.s + startSeconds);
      const e = round3(w.e + startSeconds);
      const mid = (s + e) / 2;
      const afterStart = position === 0 ? true : mid >= ownedStartSeconds;
      const beforeEnd = isLast ? true : mid < ownedEndSeconds;
      if (!afterStart || !beforeEnd) continue;
      merged.push({ t: w.t, s, e, c: w.c, ...(w.k ? { k: w.k } : {}), sp: w.sp ?? null });
    }
  });
  // Chunks are already in time order and own disjoint ranges; sorting only guards equal-time neighbours.
  return merged.sort((a, b) => a.s - b.s || a.e - b.e);
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export interface SegmentOptions {
  /** Start a new segment after a silence at least this long. */
  pauseSeconds: number;
  maxWords: number;
  maxSeconds: number;
  /** Prefer to break after sentence-ending punctuation once a segment has this many words or seconds. */
  sentenceMinWords: number;
  sentenceMinSeconds: number;
}

export const DEFAULT_SEGMENT_OPTIONS: SegmentOptions = {
  pauseSeconds: 1.2,
  maxWords: 40,
  maxSeconds: 20,
  sentenceMinWords: 8,
  sentenceMinSeconds: 3,
};

const SENTENCE_END = /[.!?…]["')\]]*$/;

/**
 * Groups words into readable segments: a new one starts at a speaker change, a long pause, or a sentence end
 * (once the segment is big enough to be worth ending), and no segment grows past the limits.
 */
export function buildSegments(
  words: MergedWord[],
  speakerOf: (w: MergedWord) => string | null,
  options: SegmentOptions = DEFAULT_SEGMENT_OPTIONS,
): TranscriptSegmentDto[] {
  const segments: TranscriptSegmentDto[] = [];
  let current: MergedWord[] = [];
  let currentSpeaker: string | null = null;

  const flush = () => {
    if (!current.length) return;
    segments.push({
      index: segments.length,
      start: current[0]!.s,
      end: current[current.length - 1]!.e,
      speaker: currentSpeaker,
      text: current.map((w) => w.t).join(' '),
      words: current.map(({ t, s, e, c, k }) => ({ t, s, e, c, ...(k ? { k } : {}) })),
    });
    current = [];
  };

  for (const w of words) {
    const speaker = speakerOf(w);
    if (current.length) {
      const prev = current[current.length - 1]!;
      const speakerChanged = speaker !== currentSpeaker;
      const longPause = w.s - prev.e >= options.pauseSeconds;
      const tooLong = current.length >= options.maxWords || w.e - current[0]!.s > options.maxSeconds;
      const sentenceDone =
        SENTENCE_END.test(prev.t) &&
        (current.length >= options.sentenceMinWords || prev.e - current[0]!.s >= options.sentenceMinSeconds);
      if (speakerChanged || longPause || tooLong || sentenceDone) flush();
    }
    if (!current.length) currentSpeaker = speaker;
    current.push(w);
  }
  flush();
  return segments;
}

export interface SpeakerInfo {
  /** True only when labels can be trusted across the whole video. */
  reliable: boolean;
  count: number;
  label: (w: MergedWord) => string | null;
}

/**
 * Speaker labels come from the provider per call, and each call numbers speakers from scratch, so "speaker_0" in
 * one chunk is not necessarily "speaker_0" in the next. Labels are therefore exposed only when the whole video
 * was transcribed as ONE chunk. Otherwise every speaker is null rather than wrong.
 */
export function speakerInfo(words: MergedWord[], chunkCount: number): SpeakerInfo {
  const ids: string[] = [];
  if (chunkCount === 1) {
    for (const w of words) if (w.sp && !ids.includes(w.sp)) ids.push(w.sp);
  }
  if (chunkCount !== 1 || ids.length === 0) return { reliable: false, count: 0, label: () => null };
  return { reliable: true, count: ids.length, label: (w) => (w.sp ? `Speaker ${ids.indexOf(w.sp) + 1}` : null) };
}

/** The dominant language: the one covering the most transcribed audio (ties go to the earlier chunk). */
export function dominantLanguage(
  chunks: { language: string | null; probability: number | null; audioSeconds: number }[],
): { language: string | null; probability: number | null } {
  const byLanguage = new Map<string, { seconds: number; weighted: number }>();
  for (const c of chunks) {
    if (!c.language) continue;
    const entry = byLanguage.get(c.language) ?? { seconds: 0, weighted: 0 };
    entry.seconds += c.audioSeconds;
    entry.weighted += (c.probability ?? 0) * c.audioSeconds;
    byLanguage.set(c.language, entry);
  }
  let best: { language: string; seconds: number; weighted: number } | null = null;
  for (const [language, v] of byLanguage) if (!best || v.seconds > best.seconds) best = { language, ...v };
  if (!best) return { language: null, probability: null };
  return { language: best.language, probability: best.seconds > 0 ? round4(best.weighted / best.seconds) : null };
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
