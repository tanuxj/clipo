import { activeStages, nextStage, overallProgress, planAudioChunks, retryDelayMs, stageWeights } from '../processing.plan';

describe('planAudioChunks', () => {
  const total = (chunks: ReturnType<typeof planAudioChunks>) => chunks.reduce((n, c) => n + (c.ownedEndSeconds - c.ownedStartSeconds), 0);

  it('uses a single chunk for short media', () => {
    expect(planAudioChunks(125.5, 1200)).toEqual([
      { index: 0, startSeconds: 0, durationSeconds: 125.5, ownedStartSeconds: 0, ownedEndSeconds: 125.5 },
    ]);
    expect(planAudioChunks(1200, 1200)).toHaveLength(1);
  });

  it('cuts long media into consecutive chunks with exact offsets (no overlap)', () => {
    expect(planAudioChunks(3000, 1200).map((c) => [c.startSeconds, c.durationSeconds])).toEqual([
      [0, 1200],
      [1200, 1200],
      [2400, 600],
    ]);
  });

  it('never leaves gaps or overlaps between owned ranges, whatever the duration or padding', () => {
    for (const overlap of [0, 4, 12.5]) {
      for (const duration of [59.999, 1200.001, 2401, 3599.5, 7200, 14_399.123, 1]) {
        const chunks = planAudioChunks(duration, 1200, overlap);
        let cursor = 0;
        for (const c of chunks) {
          expect(c.ownedStartSeconds).toBeCloseTo(cursor, 6);
          expect(c.ownedEndSeconds).toBeGreaterThan(c.ownedStartSeconds);
          cursor = c.ownedEndSeconds;
        }
        expect(cursor).toBeCloseTo(duration, 3);
        expect(total(chunks)).toBeCloseTo(duration, 3);
        expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
      }
    }
  });

  describe('overlap', () => {
    it('pads both sides of internal boundaries so a cut word is complete in a neighbour', () => {
      const chunks = planAudioChunks(3000, 1200, 4);
      expect(chunks.map((c) => [c.startSeconds, c.durationSeconds, c.ownedStartSeconds, c.ownedEndSeconds])).toEqual([
        [0, 1204, 0, 1200], // no lead-in at the very start
        [1196, 1208, 1200, 2400], // 4 s before and after
        [2396, 604, 2400, 3000], // no tail past the end
      ]);
    });

    it('covers the whole video: every chunk contains its owned range plus the padding, clamped to the video', () => {
      for (const c of planAudioChunks(7200, 600, 4)) {
        expect(c.startSeconds).toBeLessThanOrEqual(c.ownedStartSeconds);
        expect(c.startSeconds + c.durationSeconds).toBeGreaterThanOrEqual(c.ownedEndSeconds);
        expect(c.startSeconds).toBeGreaterThanOrEqual(0);
        expect(c.startSeconds + c.durationSeconds).toBeLessThanOrEqual(7200 + 1e-6);
      }
    });

    it('adds no padding to a single chunk', () => {
      expect(planAudioChunks(300, 1200, 4)).toEqual([
        { index: 0, startSeconds: 0, durationSeconds: 300, ownedStartSeconds: 0, ownedEndSeconds: 300 },
      ]);
    });
  });

  it('folds a sliver at the end into the previous chunk', () => {
    const chunks = planAudioChunks(1203, 1200); // a 3 s tail is not worth its own transcription call
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.durationSeconds).toBe(1203);
    const kept = planAudioChunks(1212, 1200); // 12 s tail stays separate
    expect(kept).toHaveLength(2);
  });

  it('rejects impossible input', () => {
    expect(() => planAudioChunks(0, 1200)).toThrow();
    expect(() => planAudioChunks(100, 0)).toThrow();
    expect(() => planAudioChunks(NaN, 10)).toThrow();
    expect(() => planAudioChunks(100, 10, -1)).toThrow();
  });
});

describe('retryDelayMs', () => {
  it('doubles from 15 s and caps at 10 minutes', () => {
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([15_000, 30_000, 60_000, 120_000]);
    expect(retryDelayMs(20)).toBe(600_000);
    expect(retryDelayMs(0)).toBe(15_000);
  });
});

describe('stages and progress', () => {
  const off = { transcription: false, scenes: false, visualAnalysis: false, highlights: false };
  const all = { transcription: true, scenes: true, visualAnalysis: true, highlights: false };

  it('builds the pipeline from configuration, in order', () => {
    expect(activeStages(off)).toEqual(['metadata', 'audio']);
    expect(activeStages({ ...off, transcription: true })).toEqual(['metadata', 'audio', 'transcription']);
    expect(activeStages({ ...off, scenes: true })).toEqual(['metadata', 'audio', 'scenes']);
    expect(activeStages(all)).toEqual(['metadata', 'audio', 'transcription', 'scenes', 'visual-analysis']);
  });

  it('never includes visual analysis without scenes (it analyses the frames scenes selects)', () => {
    expect(activeStages({ ...off, visualAnalysis: true, highlights: false })).toEqual(['metadata', 'audio']);
    expect(activeStages({ transcription: true, scenes: false, visualAnalysis: true, highlights: false })).toEqual(['metadata', 'audio', 'transcription']);
  });

  it('adds highlights last, and only when transcription is on', () => {
    const full = { transcription: true, scenes: true, visualAnalysis: true, highlights: true };
    expect(activeStages(full)).toEqual(['metadata', 'audio', 'transcription', 'scenes', 'visual-analysis', 'highlights']);
    expect(activeStages({ transcription: true, scenes: false, visualAnalysis: false, highlights: true })).toEqual(['metadata', 'audio', 'transcription', 'highlights']);
    expect(activeStages({ ...off, highlights: true })).toEqual(['metadata', 'audio']);
    expect(nextStage(full, 'visual-analysis')).toBe('highlights');
    expect(nextStage(full, 'highlights')).toBeNull();
    const sum = Object.values(stageWeights(full)).reduce((n, w) => n + (w ?? 0), 0);
    expect(sum).toBeCloseTo(100, 6);
  });

  it('walks from one stage to the next and ends after the last', () => {
    expect(nextStage(all, 'metadata')).toBe('audio');
    expect(nextStage(all, 'audio')).toBe('transcription');
    expect(nextStage(all, 'transcription')).toBe('scenes');
    expect(nextStage(all, 'scenes')).toBe('visual-analysis');
    expect(nextStage(all, 'visual-analysis')).toBeNull();
    expect(nextStage(off, 'audio')).toBeNull();
    expect(nextStage({ ...off, scenes: true }, 'audio')).toBe('scenes'); // transcription skipped
    expect(nextStage(off, 'scenes')).toBeNull(); // not part of this pipeline
  });

  it('weights always add up to 100 for the stages that run', () => {
    for (const flags of [off, all, { ...off, scenes: true }, { ...off, transcription: true }, { transcription: true, scenes: true, visualAnalysis: false, highlights: false }]) {
      const sum = Object.values(stageWeights(flags)).reduce((n, w) => n + (w ?? 0), 0);
      expect(sum).toBeCloseTo(100, 6);
    }
  });

  it('is proportional without optional stages', () => {
    expect(overallProgress([], off)).toBe(0);
    expect(overallProgress([{ stage: 'metadata', status: 'COMPLETED', progress: 100 }], off)).toBe(25);
    expect(
      overallProgress(
        [
          { stage: 'metadata', status: 'COMPLETED', progress: 100 },
          { stage: 'audio', status: 'PROCESSING', progress: 50 },
        ],
        off,
      ),
    ).toBe(63);
  });

  it('does not reach 100 until the last configured stage is done', () => {
    const early = [
      { stage: 'metadata' as const, status: 'COMPLETED', progress: 100 },
      { stage: 'audio' as const, status: 'COMPLETED', progress: 100 },
    ];
    expect(overallProgress(early, off)).toBe(100);
    expect(overallProgress(early, all)).toBeLessThan(25);
    const upToScenes = [...early, { stage: 'transcription' as const, status: 'COMPLETED', progress: 100 }, { stage: 'scenes' as const, status: 'COMPLETED', progress: 100 }];
    expect(overallProgress(upToScenes, all)).toBeLessThan(100);
    expect(overallProgress([...upToScenes, { stage: 'visual-analysis', status: 'COMPLETED', progress: 100 }], all)).toBe(100);
  });

  it('ignores a stage that is not part of the configured pipeline', () => {
    expect(overallProgress([{ stage: 'transcription', status: 'COMPLETED', progress: 100 }], off)).toBe(0);
  });
});
