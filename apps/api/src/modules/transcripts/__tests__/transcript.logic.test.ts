import {
  buildSegments,
  dominantLanguage,
  InvalidWordsError,
  mergeChunks,
  speakerInfo,
  validateChunkWords,
  type ChunkResult,
  type ChunkWord,
  type MergedWord,
} from '../transcript.logic';
import { planAudioChunks } from '../../processing/processing.plan';

/** Words every `step` seconds, `len` long, on an ABSOLUTE timeline: what a perfect recogniser would say. */
function truth(duration: number, step = 1, len = 0.6): { t: string; s: number; e: number }[] {
  const out = [];
  for (let s = 0; s + len <= duration + 1e-9; s += step) out.push({ t: `w${Math.round(s / step)}`, s, e: s + len });
  return out;
}

/** What a recogniser returns for one chunk: every ground-truth word that fits entirely inside its audio, chunk-relative. */
function recognise(plan: ReturnType<typeof planAudioChunks>[number], words: ReturnType<typeof truth>, sp = 'speaker_0'): ChunkResult {
  const end = plan.startSeconds + plan.durationSeconds;
  return {
    plan,
    words: words
      .filter((w) => w.s >= plan.startSeconds - 1e-9 && w.e <= end + 1e-9)
      .map((w) => ({ t: w.t, s: round(w.s - plan.startSeconds), e: round(w.e - plan.startSeconds), c: 0.9, sp })),
  };
}
const round = (n: number) => Math.round(n * 1000) / 1000;
const texts = (w: { t: string }[]) => w.map((x) => x.t);

describe('mergeChunks', () => {
  it('gives every word exactly once across chunk boundaries (overlap + ownership)', () => {
    for (const [duration, chunk, overlap] of [
      [150, 60, 4],
      [3000, 1200, 4],
      [95.5, 30, 2],
      [61, 60, 4],
      [600, 100, 10],
    ] as const) {
      const words = truth(duration);
      const plans = planAudioChunks(duration, chunk, overlap);
      const merged = mergeChunks(plans.map((p) => recognise(p, words)));
      expect(texts(merged)).toEqual(texts(words));
      // and on the original timeline
      merged.forEach((m, i) => {
        expect(m.s).toBeCloseTo(words[i]!.s, 3);
        expect(m.e).toBeCloseTo(words[i]!.e, 3);
      });
    }
  });

  it('keeps a word that straddles a boundary whole, from the chunk where it is complete', () => {
    const plans = planAudioChunks(120, 60, 4); // boundary at 60
    // A long word from 59.5 to 60.9 straddles the boundary; both chunks hear all of it thanks to the overlap.
    const straddle = { t: 'straddling', s: 59.5, e: 60.9 };
    const words = [{ t: 'before', s: 10, e: 10.5 }, straddle, { t: 'after', s: 100, e: 100.5 }];
    const merged = mergeChunks(plans.map((p) => recognise(p, words)));
    expect(texts(merged)).toEqual(['before', 'straddling', 'after']);
    expect(merged[1]).toMatchObject({ s: 59.5, e: 60.9 });
  });

  it('keeps a word that both chunks heard in their overlap only once', () => {
    const plans = planAudioChunks(120, 60, 4); // chunk 0 hears 0-64, chunk 1 hears 56-120; boundary at 60
    const heardTwice = { t: 'twice', s: 57, e: 57.5 }; // in the overlap: both chunks recognise it
    const merged = mergeChunks(plans.map((p) => recognise(p, [heardTwice])));
    expect(texts(merged)).toEqual(['twice']);
    expect(merged[0]!.s).toBe(57);
    // The same holds just after the boundary.
    const after = mergeChunks(plans.map((p) => recognise(p, [{ t: 'later', s: 62, e: 62.5 }])));
    expect(texts(after)).toEqual(['later']);
  });

  it('applies each chunk offset (exact original-timeline positions)', () => {
    const plans = planAudioChunks(300, 100, 0);
    const merged = mergeChunks(
      plans.map((p) => ({ plan: p, words: [{ t: `c${p.index}`, s: 1, e: 1.5, c: null }] })),
    );
    expect(merged.map((m) => [m.t, m.s, m.e])).toEqual([
      ['c0', 1, 1.5],
      ['c1', 101, 101.5],
      ['c2', 201, 201.5],
    ]);
  });

  it('does not depend on the order chunks arrive in', () => {
    const words = truth(150);
    const plans = planAudioChunks(150, 60, 4);
    const forward = mergeChunks(plans.map((p) => recognise(p, words)));
    const shuffled = mergeChunks([...plans].reverse().map((p) => recognise(p, words)));
    expect(texts(shuffled)).toEqual(texts(forward));
  });

  it('handles a chunk with no speech', () => {
    const plans = planAudioChunks(120, 60, 4);
    const merged = mergeChunks([
      { plan: plans[0]!, words: [{ t: 'hello', s: 5, e: 5.4, c: 1 }] },
      { plan: plans[1]!, words: [] },
    ]);
    expect(texts(merged)).toEqual(['hello']);
    expect(mergeChunks([{ plan: plans[0]!, words: [] }])).toEqual([]);
  });

  it('keeps non-speech markers and speaker ids', () => {
    const plans = planAudioChunks(10, 60, 0);
    const merged = mergeChunks([{ plan: plans[0]!, words: [{ t: '(laughter)', s: 1, e: 2, c: 0.8, k: 'e', sp: 'speaker_1' }] }]);
    expect(merged[0]).toMatchObject({ t: '(laughter)', k: 'e', sp: 'speaker_1' });
  });
});

describe('validateChunkWords', () => {
  const ok: ChunkWord = { t: 'hi', s: 0, e: 0.5, c: 0.9 };

  it('accepts clean words and an empty list', () => {
    expect(() => validateChunkWords([ok, { t: 'there', s: 0.6, e: 1, c: null }], 5)).not.toThrow();
    expect(() => validateChunkWords([], 5)).not.toThrow();
  });

  it.each([
    ['empty text', { ...ok, t: '' }],
    ['NaN time', { ...ok, s: NaN }],
    ['end before start', { ...ok, s: 2, e: 1 }],
    ['negative start', { ...ok, s: -1, e: 0 }],
    ['past the end of the audio', { ...ok, s: 4.9, e: 9 }],
    ['confidence above 1', { ...ok, c: 1.5 }],
    ['confidence below 0', { ...ok, c: -0.1 }],
  ])('rejects %s', (_label, word) => {
    expect(() => validateChunkWords([word as ChunkWord], 5)).toThrow(InvalidWordsError);
  });

  it('rejects words out of order', () => {
    expect(() => validateChunkWords([{ ...ok, s: 2, e: 2.5 }, ok], 5)).toThrow(/out of order/);
  });

  it('tolerates a word ending a hair after the audio does', () => {
    expect(() => validateChunkWords([{ ...ok, s: 4.8, e: 5.4 }], 5)).not.toThrow();
  });
});

describe('buildSegments', () => {
  const word = (t: string, s: number, e = s + 0.4, sp: string | null = null): MergedWord => ({ t, s, e, c: 0.9, sp });
  const none = () => null;

  it('splits on a long pause', () => {
    const segs = buildSegments([word('one', 0), word('two', 0.5), word('three', 5)], none);
    expect(segs.map((s) => s.text)).toEqual(['one two', 'three']);
  });

  it('does not split on a short pause', () => {
    expect(buildSegments([word('one', 0), word('two', 1.0)], none)).toHaveLength(1);
  });

  it('splits when the speaker changes', () => {
    const segs = buildSegments([word('hi', 0, 0.3, 'speaker_0'), word('hello', 0.4, 0.8, 'speaker_1')], (w) => w.sp);
    expect(segs.map((s) => [s.speaker, s.text])).toEqual([
      ['speaker_0', 'hi'],
      ['speaker_1', 'hello'],
    ]);
  });

  it('ends a segment at a sentence end only once it is big enough, so there are no one-word segments', () => {
    const short = buildSegments([word('Yes.', 0, 0.3), word('Fine', 0.4)], none);
    expect(short).toHaveLength(1);
    const long = Array.from({ length: 9 }, (_, i) => word(i === 8 ? 'end.' : `w${i}`, i * 0.4));
    const segs = buildSegments([...long, word('Next', 4.0)], none);
    expect(segs.map((s) => s.words.length)).toEqual([9, 1]);
  });

  it('caps segment length in words and seconds', () => {
    const many = Array.from({ length: 100 }, (_, i) => word(`w${i}`, i * 0.3));
    for (const s of buildSegments(many, none)) {
      expect(s.words.length).toBeLessThanOrEqual(40);
      expect(s.end - s.start).toBeLessThanOrEqual(20.5);
    }
  });

  it('keeps every word, in order, exactly once', () => {
    const many = Array.from({ length: 333 }, (_, i) => word(`w${i}`, i * 0.5 + Math.floor(i / 50) * 3));
    const segs = buildSegments(many, none);
    expect(segs.flatMap((s) => s.words.map((w) => w.t))).toEqual(many.map((w) => w.t));
    expect(segs.map((s) => s.index)).toEqual(segs.map((_, i) => i));
    for (const s of segs) {
      expect(s.start).toBe(s.words[0]!.s);
      expect(s.end).toBe(s.words[s.words.length - 1]!.e);
    }
  });

  it('returns nothing for no words, and strips the internal speaker field from stored words', () => {
    expect(buildSegments([], none)).toEqual([]);
    const [seg] = buildSegments([word('a', 0, 0.2, 'speaker_0')], none);
    expect(seg!.words[0]).toEqual({ t: 'a', s: 0, e: 0.2, c: 0.9 });
  });
});

describe('speakerInfo', () => {
  const w = (sp: string | null): MergedWord => ({ t: 'x', s: 0, e: 1, c: null, sp });

  it('labels speakers by first appearance when the video is a single chunk', () => {
    const info = speakerInfo([w('speaker_3'), w('speaker_1'), w('speaker_3')], 1);
    expect(info.reliable).toBe(true);
    expect(info.count).toBe(2);
    expect([w('speaker_3'), w('speaker_1')].map(info.label)).toEqual(['Speaker 1', 'Speaker 2']);
  });

  it('refuses to label speakers across several chunks, because each call numbers them from scratch', () => {
    const info = speakerInfo([w('speaker_0'), w('speaker_1')], 3);
    expect(info).toMatchObject({ reliable: false, count: 0 });
    expect(info.label(w('speaker_0'))).toBeNull();
  });

  it('reports no labels when the provider gave none', () => {
    expect(speakerInfo([w(null), w(null)], 1)).toMatchObject({ reliable: false, count: 0 });
    expect(speakerInfo([], 1).reliable).toBe(false);
  });
});

describe('dominantLanguage', () => {
  it('picks the language covering the most audio, with a duration-weighted probability', () => {
    const r = dominantLanguage([
      { language: 'eng', probability: 0.9, audioSeconds: 600 },
      { language: 'spa', probability: 0.99, audioSeconds: 100 },
      { language: 'eng', probability: 0.7, audioSeconds: 200 },
    ]);
    expect(r.language).toBe('eng');
    expect(r.probability).toBeCloseTo((0.9 * 600 + 0.7 * 200) / 800, 4);
  });

  it('handles chunks with no language', () => {
    expect(dominantLanguage([{ language: null, probability: null, audioSeconds: 10 }])).toEqual({ language: null, probability: null });
    expect(dominantLanguage([])).toEqual({ language: null, probability: null });
  });
});
