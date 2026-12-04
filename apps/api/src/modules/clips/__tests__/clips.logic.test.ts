import {
  applyCueEdits,
  buildAss,
  buildCues,
  cleanCueText,
  InvalidCuesError,
  resolveReframe,
  toSrt,
  toVtt,
  type SourceWord,
} from '../clips.logic';

const words = (text: string, from: number, step = 0.4): SourceWord[] =>
  text.split(' ').map((t, i) => ({ t, s: from + i * step, e: from + i * step + step * 0.9 }));

describe('buildCues', () => {
  it('keeps only words inside the range and times them from the clip start', () => {
    const all = [...words('before the clip begins', 0), ...words('this is inside the clip', 10), ...words('after it ends', 20)];
    const cues = buildCues(all, 10, 18);
    expect(cues.map((c) => c.text).join(' ')).toBe('this is inside the clip');
    expect(cues[0]!.start).toBe(0);
    expect(cues[0]!.words[1]!.s).toBeCloseTo(0.4, 3);
  });

  it('decides by the word midpoint, so a word cut by the boundary is kept once', () => {
    const w: SourceWord[] = [{ t: 'cut', s: 9.5, e: 10.3 }, { t: 'kept', s: 10.4, e: 10.8 }];
    expect(buildCues(w, 10, 20).flatMap((c) => c.words.map((x) => x.w))).toEqual(['kept']);
  });

  it('breaks on a long pause, on sentence ends and at 7 words', () => {
    const a = [...words('one two three four.', 0), ...words('five six', 1.9), ...words('a b c d e f g h i', 5)];
    const cues = buildCues(a, 0, 20);
    expect(cues[0]!.text).toBe('one two three four.');
    expect(cues[1]!.text).toBe('five six');
    expect(cues.every((c) => c.words.length <= 7)).toBe(true);
    expect(cues.length).toBe(4);
  });

  it('skips sound annotations and blank words', () => {
    const w: SourceWord[] = [{ t: '(laughter)', s: 0, e: 1, k: 'e' }, { t: '  ', s: 1, e: 1.2 }, { t: 'hi', s: 1.2, e: 1.5 }];
    expect(buildCues(w, 0, 5).map((c) => c.text)).toEqual(['hi']);
  });

  it('returns no cues when nothing was said', () => {
    expect(buildCues([], 0, 10)).toEqual([]);
  });
});

describe('applyCueEdits', () => {
  const previous = buildCues(words('one two three four', 0), 0, 10);
  it('keeps per-word timing when the word count is unchanged', () => {
    const out = applyCueEdits([{ start: previous[0]!.start, end: previous[0]!.end, text: 'uno dos tres cuatro' }], previous, 10);
    expect(out[0]!.words.map((w) => w.w)).toEqual(['uno', 'dos', 'tres', 'cuatro']);
    expect(out[0]!.words[2]!.s).toBe(previous[0]!.words[2]!.s);
  });
  it('spreads words evenly when the count changes', () => {
    const out = applyCueEdits([{ start: 0, end: 2, text: 'only two' }], previous, 10);
    expect(out[0]!.words).toEqual([{ w: 'only', s: 0, e: 1 }, { w: 'two', s: 1, e: 2 }]);
  });
  it('drops emptied lines and cleans control and bidi characters', () => {
    const out = applyCueEdits([{ start: 0, end: 1, text: '   ' }, { start: 1, end: 2, text: 'a‮b\u0007c  d' }], [], 10);
    expect(out.map((c) => c.text)).toEqual(['abc d']);
  });
  it('refuses overlap, disorder, outside the clip and too-short lines', () => {
    expect(() => applyCueEdits([{ start: 0, end: 2, text: 'a' }, { start: 1, end: 3, text: 'b' }], [], 10)).toThrow(InvalidCuesError);
    expect(() => applyCueEdits([{ start: 0, end: 11, text: 'a' }], [], 10)).toThrow(InvalidCuesError);
    expect(() => applyCueEdits([{ start: 0, end: 0.05, text: 'a' }], [], 10)).toThrow(InvalidCuesError);
    expect(() => applyCueEdits([{ start: 0, end: 1, text: 'x'.repeat(201) }], [], 10)).toThrow(InvalidCuesError);
  });
  it('cleanCueText collapses whitespace', () => {
    expect(cleanCueText(' a \n\t b ')).toBe('a b');
  });
});

describe('resolveReframe', () => {
  const base = { aspect: '9:16' as const, sourceWidth: 1920, sourceHeight: 1080, fit: 'fill' as const, manualCenterX: null };
  // A 9:16 window over a 16:9 source is 0.3164 of the width.
  it('centres on a face', () => {
    const r = resolveReframe({ ...base, facesByFrame: [[{ x: 0.6, y: 0.2, w: 0.1, h: 0.2 }]] });
    expect(r.mode).toBe('fill');
    expect(r.centerX).toBeCloseTo(0.65, 2);
    expect(r.warnings).toEqual([]);
  });
  it('keeps the window inside the picture when the face is at the edge', () => {
    const r = resolveReframe({ ...base, facesByFrame: [[{ x: 0.95, y: 0.2, w: 0.04, h: 0.1 }]] });
    expect(r.centerX).toBeCloseTo(1 - 0.3164 / 2, 2);
  });
  it('shows the whole picture over a blur when faces are too far apart, and says why', () => {
    const r = resolveReframe({ ...base, facesByFrame: [[{ x: 0.05, y: 0.2, w: 0.1, h: 0.2 }], [{ x: 0.85, y: 0.2, w: 0.1, h: 0.2 }]] });
    expect(r).toMatchObject({ mode: 'blur', warnings: ['faces_spread'] });
  });
  it('centres and warns when there is no face data', () => {
    expect(resolveReframe({ ...base, facesByFrame: [] })).toEqual({ mode: 'fill', centerX: 0.5, warnings: ['no_face_data'] });
  });
  it('a manual choice wins over faces and is clamped', () => {
    const r = resolveReframe({ ...base, manualCenterX: 0.01, facesByFrame: [[{ x: 0.6, y: 0.2, w: 0.1, h: 0.2 }]] });
    expect(r.centerX).toBeCloseTo(0.3164 / 2, 2);
    expect(r.warnings).toEqual([]);
  });
  it('blur is honoured, and no crop is needed when the shapes match', () => {
    expect(resolveReframe({ ...base, fit: 'blur', facesByFrame: [] }).mode).toBe('blur');
    expect(resolveReframe({ ...base, aspect: '16:9', facesByFrame: [] })).toEqual({ mode: 'fill', centerX: 0.5, warnings: [] });
  });
});

describe('exports', () => {
  const cues = buildCues(words('hello there <b> & friends', 0), 0, 10);
  it('writes SRT with comma timestamps and numbering', () => {
    expect(toSrt(cues)).toMatch(/^1\n00:00:00,000 --> 00:00:\d\d,\d{3}\nhello there <b> & friends\n$/);
  });
  it('writes VTT with a header and escapes markup', () => {
    const v = toVtt(cues);
    expect(v.startsWith('WEBVTT\n\n00:00:00.000 --> ')).toBe(true);
    expect(v).toContain('&lt;b&gt; &amp; friends');
  });
});

describe('buildAss', () => {
  const cues = buildCues(words('say it with {braces} and \\back', 0), 0, 10);
  const mk = (preset: 'minimal' | 'bold' | 'podcast' | 'highlighted' | 'karaoke' | 'clean') =>
    buildAss(cues, { enabled: true, preset, position: 'bottom' }, 1080, 1920)!;
  it('returns null when captions are off or there are no cues', () => {
    expect(buildAss(cues, { enabled: false, preset: 'bold', position: 'bottom' }, 1080, 1920)).toBeNull();
    expect(buildAss([], { enabled: true, preset: 'bold', position: 'bottom' }, 1080, 1920)).toBeNull();
  });
  it('sizes to the output and never lets text inject markup', () => {
    for (const p of ['minimal', 'bold', 'podcast', 'highlighted', 'karaoke', 'clean'] as const) {
      const ass = mk(p);
      expect(ass).toContain('PlayResX: 1080');
      expect(ass).toContain('PlayResY: 1920');
      expect(ass).not.toMatch(/\{braces\}/i);
      const text = ass.split('\n').filter((l) => l.startsWith('Dialogue')).join('\n');
      expect(text).not.toMatch(/\{(?!\\)/); // every { in an event starts our own override tag
    }
  });
  it('karaoke sweeps each word and highlighted emits one event per word', () => {
    expect(mk('karaoke')).toMatch(/\{\\kf\d+\}/);
    const events = mk('highlighted').split('\n').filter((l) => l.startsWith('Dialogue')).length;
    expect(events).toBeGreaterThanOrEqual(cues.reduce((n, c) => n + c.words.length, 0) - 1);
  });
  it('uppercases bold, keeps minimal as spoken, and honours position', () => {
    expect(mk('bold')).toContain('SAY IT');
    expect(mk('minimal')).toContain('say it');
    const top = buildAss(cues, { enabled: true, preset: 'clean', position: 'top' }, 1080, 1920)!;
    expect(top).toMatch(/,8,\d+,\d+,\d+,1\n/);
  });
});
