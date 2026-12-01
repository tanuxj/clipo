import { overallProgress, planAudioChunks, retryDelayMs } from '../processing.plan';

describe('planAudioChunks', () => {
  const total = (chunks: ReturnType<typeof planAudioChunks>) => chunks.reduce((n, c) => n + c.durationSeconds, 0);

  it('uses a single chunk for short media', () => {
    expect(planAudioChunks(125.5, 1200)).toEqual([{ index: 0, startSeconds: 0, durationSeconds: 125.5 }]);
    expect(planAudioChunks(1200, 1200)).toHaveLength(1);
  });

  it('cuts long media into consecutive chunks with exact offsets', () => {
    expect(planAudioChunks(3000, 1200).map((c) => [c.startSeconds, c.durationSeconds])).toEqual([
      [0, 1200],
      [1200, 1200],
      [2400, 600],
    ]);
  });

  it('never leaves gaps or overlaps, whatever the duration', () => {
    for (const duration of [59.999, 1200.001, 2401, 3599.5, 7200, 14_399.123, 1]) {
      const chunks = planAudioChunks(duration, 1200);
      let cursor = 0;
      for (const c of chunks) {
        expect(c.startSeconds).toBeCloseTo(cursor, 6);
        expect(c.durationSeconds).toBeGreaterThan(0);
        cursor += c.durationSeconds;
      }
      expect(total(chunks)).toBeCloseTo(duration, 3);
      expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
    }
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
  });
});

describe('retryDelayMs', () => {
  it('doubles from 15 s and caps at 10 minutes', () => {
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([15_000, 30_000, 60_000, 120_000]);
    expect(retryDelayMs(20)).toBe(600_000);
    expect(retryDelayMs(0)).toBe(15_000);
  });
});

describe('overallProgress', () => {
  it('weights stages and clamps', () => {
    expect(overallProgress([])).toBe(0);
    expect(overallProgress([{ stage: 'metadata', status: 'COMPLETED', progress: 100 }])).toBe(20);
    expect(
      overallProgress([
        { stage: 'metadata', status: 'COMPLETED', progress: 100 },
        { stage: 'audio', status: 'PROCESSING', progress: 50 },
      ]),
    ).toBe(60);
    expect(
      overallProgress([
        { stage: 'metadata', status: 'COMPLETED', progress: 100 },
        { stage: 'audio', status: 'COMPLETED', progress: 100 },
      ]),
    ).toBe(100);
  });
});
