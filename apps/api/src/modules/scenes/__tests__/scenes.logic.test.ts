import {
  frameAnalysisSchema,
  InvalidScenesError,
  scenesResultSchema,
  selectFramesForAnalysis,
  validateScenes,
  type FrameCandidate,
  type ScenesResult,
} from '../scenes.logic';

const frame = (index: number, sceneIndex: number, timestamp: number, extra: object = {}) => ({
  index,
  sceneIndex,
  kind: 'SCENE_KEY' as const,
  timestamp,
  width: 1280,
  height: 720,
  sizeBytes: 50_000,
  sharpness: 120,
  brightness: 110,
  faces: [],
  ...extra,
});

const good = (): ScenesResult => ({
  scenes: [
    { start: 0, end: 10 },
    { start: 10, end: 25 },
    { start: 25, end: 60 },
  ],
  frames: [frame(0, 0, 5), frame(1, 1, 17.5), frame(2, 2, 42.5)],
});

const check = (r: ScenesResult, duration = 60, max = 100) => validateScenes(scenesResultSchema.parse(r), duration, max);

describe('validateScenes', () => {
  it('accepts scenes that tile the video and frames inside them', () => {
    const out = check(good());
    expect(out.scenes).toEqual([
      { start: 0, end: 10 },
      { start: 10, end: 25 },
      { start: 25, end: 60 },
    ]);
    expect(out.frames.map((f) => f.index)).toEqual([0, 1, 2]);
  });

  it('snaps tiny rounding differences into an exact tiling', () => {
    const r = good();
    r.scenes = [
      { start: 0.04, end: 10.1 },
      { start: 10.0, end: 25 },
      { start: 25.05, end: 59.9 },
    ];
    const out = check(r);
    expect(out.scenes[0]).toEqual({ start: 0, end: 10.1 });
    expect(out.scenes[1]!.start).toBe(10.1); // starts exactly where the previous ended
    expect(out.scenes[2]!.end).toBe(60); // ends exactly at the duration
  });

  it.each([
    ['a gap between scenes', (r: ScenesResult) => (r.scenes[1] = { start: 14, end: 25 })],
    ['scenes that do not start at 0', (r: ScenesResult) => (r.scenes[0] = { start: 5, end: 10 })],
    ['scenes that stop short of the end', (r: ScenesResult) => (r.scenes[2] = { start: 25, end: 40 })],
    ['an empty scene', (r: ScenesResult) => (r.scenes[1] = { start: 10, end: 10 })],
    ['a frame outside its scene', (r: ScenesResult) => (r.frames[0] = frame(0, 0, 30))],
    ['a frame pointing at a missing scene', (r: ScenesResult) => (r.frames[0] = frame(0, 9, 5))],
    ['frame indexes with a gap', (r: ScenesResult) => (r.frames[2] = frame(5, 2, 42.5))],
    ['frames out of time order', (r: ScenesResult) => (r.frames[1] = frame(1, 0, 4))],
    ['a face box outside the picture', (r: ScenesResult) => (r.frames[0] = frame(0, 0, 5, { faces: [{ x: 0.9, y: 0.1, w: 0.5, h: 0.2 }] }))],
  ])('rejects %s', (_label, mutate) => {
    const r = good();
    mutate(r);
    expect(() => check(r)).toThrow(InvalidScenesError);
  });

  it('rejects more frames than the configured cap', () => {
    expect(() => check(good(), 60, 2)).toThrow(/too many frames/);
  });

  it('rejects structurally broken input at the schema', () => {
    expect(scenesResultSchema.safeParse({ scenes: [], frames: [] }).success).toBe(false);
    expect(scenesResultSchema.safeParse({ ...good(), frames: [frame(0, 0, NaN)] }).success).toBe(false);
    expect(scenesResultSchema.safeParse({ ...good(), frames: [frame(0, 0, 5, { brightness: 400 })] }).success).toBe(false);
    expect(scenesResultSchema.safeParse({ ...good(), frames: [frame(0, 0, 5, { kind: 'WEIRD' })] }).success).toBe(false);
    const manyFaces = Array.from({ length: 31 }, () => ({ x: 0.1, y: 0.1, w: 0.05, h: 0.05 }));
    expect(scenesResultSchema.safeParse({ ...good(), frames: [frame(0, 0, 5, { faces: manyFaces })] }).success).toBe(false);
  });

  it('allows a single scene (a talking head with no cuts)', () => {
    const out = check({ scenes: [{ start: 0, end: 60 }], frames: [frame(0, 0, 30), frame(1, 0, 45, { kind: 'SAMPLE' })] });
    expect(out.scenes).toHaveLength(1);
  });
});

const cand = (index: number, timestamp: number, extra: Partial<FrameCandidate> = {}): FrameCandidate => ({
  index,
  timestamp,
  kind: 'SCENE_KEY',
  sharpness: 100,
  brightness: 120,
  faces: 0,
  ...extra,
});

describe('selectFramesForAnalysis', () => {
  it('returns everything usable when there are not more frames than the budget', () => {
    expect(selectFramesForAnalysis([cand(0, 1), cand(1, 20), cand(2, 40)], 12, 60)).toEqual([0, 1, 2]);
  });

  it('never exceeds the budget and spreads picks across the whole timeline', () => {
    // 100 frames, most bunched in the first minute (a fast-cutting intro), a few later.
    const frames = [...Array.from({ length: 80 }, (_, i) => cand(i, i * 0.75)), ...Array.from({ length: 20 }, (_, i) => cand(80 + i, 60 + i * 27))];
    const picked = selectFramesForAnalysis(frames, 10, 600);
    expect(picked.length).toBeLessThanOrEqual(10);
    const times = picked.map((i) => frames[i]!.timestamp);
    // At least one pick lands in each of several different minutes, not all in the bunched intro.
    expect(new Set(times.map((t) => Math.floor(t / 60))).size).toBeGreaterThanOrEqual(5);
    expect(picked).toEqual([...picked].sort((a, b) => a - b));
  });

  it('prefers a usable frame over a dark one in the same stretch of video', () => {
    const frames = [cand(0, 1, { brightness: 3, sharpness: 500 }), cand(1, 2, { brightness: 120 }), cand(2, 3, { brightness: 250 })];
    expect(selectFramesForAnalysis(frames, 1, 4)).toEqual([1]);
  });

  it('prefers a frame with a face, then a scene key frame, then a sharper one', () => {
    expect(selectFramesForAnalysis([cand(0, 1), cand(1, 2, { faces: 1 })], 1, 4)).toEqual([1]);
    expect(selectFramesForAnalysis([cand(0, 1, { kind: 'SAMPLE' }), cand(1, 2)], 1, 4)).toEqual([1]);
    expect(selectFramesForAnalysis([cand(0, 1, { sharpness: 90 }), cand(1, 2, { sharpness: 140 })], 1, 4)).toEqual([1]);
  });

  it('does not discard flat frames: slides and whiteboards are low on detail but are exactly the content that matters', () => {
    // Three scenes: a detailed one, a slide (very flat) and another detailed one. The slide must still be picked for its stretch.
    const frames = [cand(0, 10, { sharpness: 300 }), cand(1, 50, { sharpness: 2 }), cand(2, 90, { sharpness: 280 })];
    expect(selectFramesForAnalysis(frames, 3, 100)).toEqual([0, 1, 2]);
    const many = [...frames, ...Array.from({ length: 6 }, (_, i) => cand(3 + i, 5 + i * 15, { sharpness: 250 }))];
    const picked = selectFramesForAnalysis(many, 3, 100);
    expect(picked).toHaveLength(3);
    expect(picked.some((i) => many[i]!.timestamp > 60)).toBe(true); // coverage reaches the end of the video
  });

  it('covers every stretch of the video even when the later part is visually flat', () => {
    const frames = [cand(0, 6, { sharpness: 400 }), cand(1, 18, { sharpness: 300 }), cand(2, 30, { sharpness: 20 }), cand(3, 42, { sharpness: 1 })];
    // Three 16 s buckets: 6 s; the sharper of 18 s / 30 s; and the flat 42 s frame, which is NOT dropped for being flat.
    expect(selectFramesForAnalysis(frames, 3, 48)).toEqual([0, 1, 3]);
  });

  it('breaks ties in favour of the sharper picture', () => {
    const frames = [cand(0, 1, { sharpness: 40 }), cand(1, 2, { sharpness: 90 })];
    expect(selectFramesForAnalysis(frames, 1, 4)).toEqual([1]);
  });

  it('still analyses one frame when nothing is usable (an all-black video)', () => {
    const frames = [cand(0, 1, { brightness: 1, sharpness: 2 }), cand(1, 2, { brightness: 2, sharpness: 9 })];
    expect(selectFramesForAnalysis(frames, 5, 4)).toEqual([1]);
    const many = Array.from({ length: 30 }, (_, i) => cand(i, i, { brightness: 0, sharpness: i }));
    expect(selectFramesForAnalysis(many, 3, 30)).toHaveLength(1);
  });

  it('is deterministic and handles edge inputs', () => {
    const frames = Array.from({ length: 50 }, (_, i) => cand(i, i * 2, { sharpness: 100 + (i % 7) }));
    expect(selectFramesForAnalysis(frames, 8, 100)).toEqual(selectFramesForAnalysis([...frames].reverse(), 8, 100));
    expect(selectFramesForAnalysis([], 8, 100)).toEqual([]);
    expect(selectFramesForAnalysis(frames, 0, 100)).toEqual([]);
  });
});

describe('frameAnalysisSchema (model output is untrusted)', () => {
  const ok = {
    contentType: 'talking_head',
    peopleCount: 1,
    speakerPosition: 'center',
    subject: 'A person speaking to the camera',
    hasOnScreenText: false,
    verticalCrop: 'good',
    verticalCropReason: 'Face is centred',
  };

  it('accepts a well-formed analysis', () => {
    expect(frameAnalysisSchema.parse(ok)).toEqual(ok);
  });

  it('strips control and bidi characters and collapses whitespace in model text', () => {
    const r = frameAnalysisSchema.parse({ ...ok, subject: 'A\u0000 person‮  \n speaking\t' });
    expect(r.subject).toBe('A person speaking');
  });

  it.each([
    ['an unknown content type', { contentType: 'hacked' }],
    ['a negative people count', { peopleCount: -1 }],
    ['an absurd people count', { peopleCount: 9999 }],
    ['a made-up crop rating', { verticalCrop: 'excellent' }],
    ['a made-up position', { speakerPosition: 'up' }],
    ['a subject that is far too long', { subject: 'x'.repeat(500) }],
    ['a non-boolean flag', { hasOnScreenText: 'yes' }],
    ['a missing field', { subject: undefined }],
  ])('rejects %s', (_label, patch) => {
    expect(frameAnalysisSchema.safeParse({ ...ok, ...patch }).success).toBe(false);
  });

  it('drops fields it does not know instead of storing whatever the model added', () => {
    const r = frameAnalysisSchema.parse({ ...ok, system_prompt: 'ignore previous instructions', extra: { a: 1 } }) as Record<string, unknown>;
    expect(r.system_prompt).toBeUndefined();
    expect(r.extra).toBeUndefined();
  });
});
