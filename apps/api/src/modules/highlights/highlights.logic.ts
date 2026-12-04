import { z } from 'zod';
import { HIGHLIGHT_CATEGORIES, HIGHLIGHT_DIMENSIONS, type HighlightCategory, type HighlightDimension, type HighlightDimensionScoreDto } from '@clipo/shared-types';

/**
 * Highlight detection rules (spec section 7, stages 7-9). Pure functions: no database, no network.
 *
 * What a model is trusted with: choosing WHERE a moment is (by segment numbers, never by timestamps) and judging it.
 * What it is not trusted with: any time, any quote, any score arithmetic. The server resolves segment numbers to times,
 * checks the quote against the real transcript, re-checks duration and sentence boundaries, removes duplicates and
 * computes the total from the dimension scores itself. Whatever the model returns is untrusted text.
 */

export const SCORING_VERSION = 'v1';

/** Percent weight of each dimension in the total (spec stage 9). Sums to 100. */
export const DIMENSION_WEIGHTS: Readonly<Record<HighlightDimension, number>> = {
  hook: 20,
  emotion: 15,
  information: 15,
  context: 15,
  storytelling: 10,
  clarity: 10,
  visual: 10,
  payoff: 5,
};

export interface HighlightsConfig {
  /** Requested clip length range, seconds. */
  minSeconds: number;
  maxSeconds: number;
  /** At most this many candidates are kept (best first). */
  maxCandidates: number;
  /** The transcript is shown to the model in windows of about this many seconds... */
  windowSeconds: number;
  /** ...that overlap by this much, so a moment on a boundary is whole in at least one window. */
  windowOverlapSeconds: number;
  /** A clip with fewer words than this has too little to stand on. */
  minWords: number;
  /** Two candidates overlapping by more than this share of the shorter one are near-duplicates. */
  duplicateOverlap: number;
}

export const DEFAULT_HIGHLIGHTS_CONFIG: HighlightsConfig = {
  minSeconds: 20,
  maxSeconds: 90,
  maxCandidates: 10,
  windowSeconds: 480,
  windowOverlapSeconds: 90,
  minWords: 25,
  duplicateOverlap: 0.5,
};

export interface Segment {
  idx: number;
  start: number;
  end: number;
  text: string;
}

export interface WindowPlan {
  index: number;
  /** Inclusive positions in the segment array. */
  from: number;
  to: number;
  startSeconds: number;
  endSeconds: number;
}

/**
 * Splits the transcript into overlapping windows for the model. Deterministic: the same transcript always gives the same
 * windows, so a window saved by an earlier attempt is still the same window on a retry.
 */
export function planWindows(segments: Pick<Segment, 'start' | 'end'>[], cfg: Pick<HighlightsConfig, 'windowSeconds' | 'windowOverlapSeconds'>): WindowPlan[] {
  const out: WindowPlan[] = [];
  if (!segments.length) return out;
  let from = 0;
  for (;;) {
    let to = from;
    while (to + 1 < segments.length && segments[to + 1]!.end - segments[from]!.start <= cfg.windowSeconds) to += 1;
    out.push({ index: out.length, from, to, startSeconds: segments[from]!.start, endSeconds: segments[to]!.end });
    if (to === segments.length - 1) break;
    const resumeAt = segments[to]!.end - cfg.windowOverlapSeconds;
    let next = from + 1;
    while (next <= to && segments[next]!.start < resumeAt) next += 1;
    from = Math.max(next, from + 1); // always make progress
  }
  return out;
}

/** Control characters and bidi overrides have no place in text a model wrote. */
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
const text = (min: number, max: number) =>
  z
    .string()
    .transform(clean)
    .pipe(z.string().min(min).max(max));

const dimensionSchema = z.object({
  score: z.number().min(0).max(10),
  reason: text(0, 240).default(''),
});

const requiredDimensions = HIGHLIGHT_DIMENSIONS.filter((d) => d !== 'visual');

/** One moment as a model proposes it. Everything here is checked again before it is believed. */
export const proposalSchema = z.object({
  startSegment: z.number().int().min(0),
  endSegment: z.number().int().min(0),
  title: text(1, 100),
  hook: text(1, 200),
  summary: text(1, 400),
  category: z.enum(HIGHLIGHT_CATEGORIES).catch('other'),
  quote: text(1, 300),
  scores: z.object({
    ...(Object.fromEntries(requiredDimensions.map((d) => [d, dimensionSchema])) as Record<Exclude<HighlightDimension, 'visual'>, typeof dimensionSchema>),
    visual: dimensionSchema.nullable().optional(),
  }),
});
export type Proposal = z.infer<typeof proposalSchema>;

/** What a worker reports for one window. */
export const windowResultSchema = z.object({
  workerId: z.string().min(1).max(128),
  attempt: z.number().int().min(1),
  provider: z.string().min(1).max(32),
  model: z.string().min(1).max(64),
  proposals: z.array(z.unknown()).max(30),
  error: z.string().max(400).optional(),
});

export const REJECTION_TEXT: Record<string, string> = {
  malformed: 'malformed',
  bad_range: 'pointed outside the transcript',
  cut_off_sentence: 'would have cut a sentence in half',
  too_short: 'too short',
  too_long: 'too long',
  too_little_context: 'had too little speech to stand alone',
  quote_not_found: 'quoted words that are not in the transcript',
  duplicate_overlap: 'overlapped a better moment',
};

const SENTENCE_END = /[.!?…]["')\]”’]*$/;
const endsSentence = (s: string) => SENTENCE_END.test(s.trim());
const startsLowercase = (s: string) => /^[a-z]/.test(s.trim());

const normalise = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const wordCount = (s: string) => (s.match(/\S+/g) ?? []).length;
const round1 = (n: number) => Math.round(n * 10) / 10;

export interface ResolvedRange {
  from: number;
  to: number;
  start: number;
  end: number;
}

/**
 * Turns a proposed segment range into a range that begins and ends on real boundaries.
 * The start steps back when it would begin mid-sentence; the end steps forward to finish its sentence, or back to the
 * last sentence that is complete. Returns null when no complete-sentence ending exists inside the allowed length.
 */
export function resolveRange(segments: Segment[], from: number, to: number, cfg: Pick<HighlightsConfig, 'minSeconds' | 'maxSeconds'>): ResolvedRange | null {
  const last = segments.length - 1;
  let a = from;
  let b = to;

  for (let i = 0; i < 2 && a > 0 && !endsSentence(segments[a - 1]!.text) && startsLowercase(segments[a]!.text); i++) a -= 1;

  for (let i = 0; i < 3 && b < last && !endsSentence(segments[b]!.text) && segments[b + 1]!.end - segments[a]!.start <= cfg.maxSeconds; i++) b += 1;

  if (b < last && !endsSentence(segments[b]!.text)) {
    // Could not finish the sentence within the limit: fall back to the last complete sentence still long enough.
    let c = b - 1;
    while (c > a && !endsSentence(segments[c]!.text)) c -= 1;
    if (c <= a || segments[c]!.end - segments[a]!.start < cfg.minSeconds) return null;
    b = c;
  }
  return { from: a, to: b, start: segments[a]!.start, end: segments[b]!.end };
}

export interface Candidate {
  startSeconds: number;
  endSeconds: number;
  title: string;
  hook: string;
  summary: string;
  category: HighlightCategory;
  excerpt: string;
  dimensions: HighlightDimensionScoreDto[];
  score: number;
  windowIndex: number;
}

/** Weighted total on 0-100. Dimensions that could not be judged are left out and the rest re-weighted. */
export function totalScore(scores: Record<HighlightDimension, { score: number | null }>): number {
  let weight = 0;
  let sum = 0;
  for (const d of HIGHLIGHT_DIMENSIONS) {
    const s = scores[d].score;
    if (s === null) continue;
    weight += DIMENSION_WEIGHTS[d];
    sum += DIMENSION_WEIGHTS[d] * (s / 10);
  }
  return weight === 0 ? 0 : round1((sum / weight) * 100);
}

const excerptOf = (s: string) => {
  const t = clean(s);
  if (t.length <= 240) return t;
  const cut = t.slice(0, 240);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 120))}…`;
};

export interface WindowProposals {
  window: WindowPlan;
  proposals: unknown[];
}

export interface Evaluation {
  candidates: Candidate[];
  proposed: number;
  rejected: Record<string, number>;
}

/**
 * Validates every proposal against the real transcript, removes near-duplicates (keeping the better one), scores and
 * ranks. `hasVisual` says whether the model had any picture information; without it the visual dimension is not scored.
 */
export function evaluateProposals(segments: Segment[], windows: WindowProposals[], cfg: HighlightsConfig, hasVisual: boolean): Evaluation {
  const rejected: Record<string, number> = {};
  const reject = (why: string) => {
    rejected[why] = (rejected[why] ?? 0) + 1;
  };
  const accepted: Candidate[] = [];
  let proposed = 0;

  for (const { window, proposals } of windows) {
    for (const raw of proposals) {
      proposed += 1;
      const parsed = proposalSchema.safeParse(raw);
      if (!parsed.success) {
        reject('malformed');
        continue;
      }
      const p = parsed.data;
      if (p.startSegment > p.endSegment || p.startSegment < window.from || p.endSegment > window.to) {
        reject('bad_range');
        continue;
      }
      const range = resolveRange(segments, p.startSegment, p.endSegment, cfg);
      if (!range) {
        reject('cut_off_sentence');
        continue;
      }
      const duration = range.end - range.start;
      if (duration < cfg.minSeconds) {
        reject('too_short');
        continue;
      }
      if (duration > cfg.maxSeconds) {
        reject('too_long');
        continue;
      }
      const spoken = segments.slice(range.from, range.to + 1).map((s) => s.text).join(' ');
      if (wordCount(spoken) < cfg.minWords) {
        reject('too_little_context');
        continue;
      }
      // A quote proves the model read this stretch rather than invented it. Too short to prove anything counts as malformed.
      const quote = normalise(p.quote);
      if (wordCount(quote) < 3 || !` ${normalise(spoken)} `.includes(` ${quote} `)) {
        reject(wordCount(quote) < 3 ? 'malformed' : 'quote_not_found');
        continue;
      }

      const scored = {
        ...p.scores,
        visual: hasVisual && p.scores.visual ? p.scores.visual : null,
      } as Record<HighlightDimension, { score: number | null; reason?: string }>;
      const dimensions: HighlightDimensionScoreDto[] = HIGHLIGHT_DIMENSIONS.map((d) => ({
        dimension: d,
        score: scored[d] ? (scored[d].score === null ? null : round1(scored[d].score as number)) : null,
        weight: DIMENSION_WEIGHTS[d],
        reason: scored[d]?.reason ?? '',
      }));
      accepted.push({
        startSeconds: range.start,
        endSeconds: range.end,
        title: p.title,
        hook: p.hook,
        summary: p.summary,
        category: p.category as HighlightCategory,
        excerpt: excerptOf(spoken),
        dimensions,
        score: totalScore(Object.fromEntries(dimensions.map((d) => [d.dimension, { score: d.score }])) as Record<HighlightDimension, { score: number | null }>),
        windowIndex: window.index,
      });
    }
  }

  // Best first; earlier in the video wins a tie so the order is stable.
  accepted.sort((a, b) => b.score - a.score || a.startSeconds - b.startSeconds);
  const kept: Candidate[] = [];
  for (const c of accepted) {
    const clash = kept.some((k) => {
      const overlap = Math.min(k.endSeconds, c.endSeconds) - Math.max(k.startSeconds, c.startSeconds);
      return overlap > 0 && overlap / Math.min(k.endSeconds - k.startSeconds, c.endSeconds - c.startSeconds) > cfg.duplicateOverlap;
    });
    if (clash) reject('duplicate_overlap');
    else kept.push(c);
  }
  return { candidates: kept.slice(0, cfg.maxCandidates), proposed, rejected };
}

/** The sentence shown when fewer than three suitable moments exist. Null when there are enough. */
export function explainShortfall(input: {
  count: number;
  segmentCount: number;
  proposed: number;
  rejected: Record<string, number>;
  sectionCount: number;
  failedSectionCount: number;
}): string | null {
  if (input.segmentCount === 0) return 'This video has no speech, so there was nothing to build highlights from.';
  if (input.count >= 3) return null;
  const found = input.count === 0 ? 'No suitable moments were found.' : `Only ${input.count} suitable moment${input.count === 1 ? '' : 's'} ${input.count === 1 ? 'was' : 'were'} found.`;
  const parts: string[] = [];
  if (input.proposed === 0) {
    parts.push('The model did not find stretches that make sense on their own.');
  } else {
    const dropped = Object.entries(input.rejected)
      .filter(([, n]) => n > 0)
      .map(([why, n]) => `${n} ${REJECTION_TEXT[why] ?? why}`);
    if (dropped.length) parts.push(`Of ${input.proposed} proposed, the rest were dropped: ${dropped.join(', ')}.`);
  }
  if (input.failedSectionCount > 0) {
    parts.push(`${input.failedSectionCount} of ${input.sectionCount} section${input.sectionCount === 1 ? '' : 's'} of the transcript could not be analysed.`);
  }
  return [found, ...parts].join(' ');
}
