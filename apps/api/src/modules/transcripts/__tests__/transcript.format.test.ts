import type { TranscriptSegmentDto } from '@clipo/shared-types';
import { buildCues, formatTranscript, srtTime, toSrt, toText, toVtt, vttTime } from '../transcript.format';

const seg = (index: number, words: [string, number, number][], speaker: string | null = null): TranscriptSegmentDto => ({
  index,
  start: words[0]![1],
  end: words[words.length - 1]![2],
  speaker,
  text: words.map((w) => w[0]).join(' '),
  words: words.map(([t, s, e]) => ({ t, s, e, c: 0.9 })),
});

describe('timestamps', () => {
  it('formats SRT and VTT times', () => {
    expect(srtTime(0)).toBe('00:00:00,000');
    expect(srtTime(61.5)).toBe('00:01:01,500');
    expect(srtTime(3723.004)).toBe('01:02:03,004');
    expect(vttTime(3723.004)).toBe('01:02:03.004');
  });

  it('never prints 60 seconds or 1000 ms from rounding', () => {
    expect(srtTime(59.9996)).toBe('00:01:00,000');
    expect(srtTime(0.9996)).toBe('00:00:01,000');
    expect(srtTime(3599.9999)).toBe('01:00:00,000');
  });

  it('clamps negatives', () => {
    expect(srtTime(-3)).toBe('00:00:00,000');
  });
});

describe('buildCues', () => {
  it('splits a long segment into short cues at word boundaries, using word times', () => {
    const words: [string, number, number][] = Array.from({ length: 30 }, (_, i) => [`word${i}`, i * 0.5, i * 0.5 + 0.4]);
    const cues = buildCues([seg(0, words)]);
    expect(cues.length).toBeGreaterThan(1);
    for (const c of cues) {
      expect(c.end - c.start).toBeLessThanOrEqual(6.5);
      expect(c.text.length).toBeLessThanOrEqual(90);
    }
    expect(cues.map((c) => c.text).join(' ')).toBe(words.map((w) => w[0]).join(' '));
    expect(cues[0]!.start).toBe(0);
  });

  it('never lets one cue overlap the next', () => {
    const cues = buildCues([seg(0, [['a', 0, 3]]), seg(1, [['b', 2, 4]])]);
    expect(cues[0]!.end).toBeLessThanOrEqual(cues[1]!.start);
  });

  it('gives a very short word a minimum on-screen time', () => {
    expect(buildCues([seg(0, [['hi', 1, 1.01]])])[0]!.end - 1).toBeCloseTo(0.2, 6);
  });
});

describe('exports', () => {
  const segments = [seg(0, [['Hello', 0, 0.5], ['world.', 0.6, 1.1]], 'Speaker 1'), seg(1, [['Tom', 5, 5.4], ['&', 5.5, 5.6], ['<b>', 5.7, 5.9]])];

  it('writes numbered SRT cues with the speaker', () => {
    expect(toSrt(segments)).toBe(
      '1\n00:00:00,000 --> 00:00:01,100\nSpeaker 1: Hello world.\n\n2\n00:00:05,000 --> 00:00:05,900\nTom & <b>\n',
    );
  });

  it('writes WebVTT with a header and escaped markup', () => {
    const vtt = toVtt(segments);
    expect(vtt.startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:01.100\nSpeaker 1: Hello world.')).toBe(true);
    expect(vtt).toContain('Tom &amp; &lt;b&gt;');
    expect(vtt).not.toContain('<b>');
  });

  it('writes plain text with timestamps, hours only when needed', () => {
    expect(toText(segments)).toBe('[0:00] Speaker 1: Hello world.\n\n[0:05] Tom & <b>');
    expect(toText([seg(0, [['late', 3725, 3726]])])).toBe('[1:02:05] late');
  });

  it('produces valid empty output for an empty transcript', () => {
    expect(toSrt([])).toBe('');
    expect(toVtt([])).toBe('WEBVTT\n\n');
    expect(formatTranscript('txt', [])).toBe('\n');
  });
});
