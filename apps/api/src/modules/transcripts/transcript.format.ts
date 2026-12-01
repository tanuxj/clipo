import type { TranscriptSegmentDto, TranscriptWordDto } from '@clipo/shared-types';

/** Exports. Pure functions over stored segments, so they are easy to test and cannot disagree with the viewer. */

export const EXPORT_FORMATS = ['txt', 'srt', 'vtt'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_CONTENT_TYPES: Record<ExportFormat, string> = {
  txt: 'text/plain; charset=utf-8',
  srt: 'application/x-subrip; charset=utf-8',
  vtt: 'text/vtt; charset=utf-8',
};

/** `1:02:03.456` style pieces from seconds, rounding once on total milliseconds so 59.9996 cannot print "00:00:60,000". */
function parts(seconds: number): { h: number; m: number; s: number; ms: number } {
  const total = Math.max(0, Math.round(seconds * 1000));
  return {
    h: Math.floor(total / 3_600_000),
    m: Math.floor((total % 3_600_000) / 60_000),
    s: Math.floor((total % 60_000) / 1000),
    ms: total % 1000,
  };
}
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export const srtTime = (seconds: number) => {
  const p = parts(seconds);
  return `${pad(p.h)}:${pad(p.m)}:${pad(p.s)},${pad(p.ms, 3)}`;
};
export const vttTime = (seconds: number) => {
  const p = parts(seconds);
  return `${pad(p.h)}:${pad(p.m)}:${pad(p.s)}.${pad(p.ms, 3)}`;
};

export interface Cue {
  start: number;
  end: number;
  text: string;
  speaker: string | null;
}

export interface CueOptions {
  maxSeconds: number;
  maxChars: number;
}
export const DEFAULT_CUE_OPTIONS: CueOptions = { maxSeconds: 6, maxChars: 84 };

/**
 * Subtitle cues. A segment can be longer than is comfortable on screen, so it is split at word boundaries
 * into cues of limited duration and length, using each word's own timestamps.
 */
export function buildCues(segments: TranscriptSegmentDto[], options: CueOptions = DEFAULT_CUE_OPTIONS): Cue[] {
  const cues: Cue[] = [];
  for (const segment of segments) {
    let group: TranscriptWordDto[] = [];
    const flush = () => {
      if (!group.length) return;
      cues.push({
        start: group[0]!.s,
        end: Math.max(group[group.length - 1]!.e, group[0]!.s + 0.2),
        text: group.map((w) => w.t).join(' '),
        speaker: segment.speaker,
      });
      group = [];
    };
    for (const w of segment.words) {
      if (group.length) {
        const chars = group.reduce((n, x) => n + x.t.length + 1, 0) + w.t.length;
        if (w.e - group[0]!.s > options.maxSeconds || chars > options.maxChars) flush();
      }
      group.push(w);
    }
    flush();
  }
  // A cue must never overlap the next one on screen.
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i]!.end > cues[i + 1]!.start) cues[i]!.end = cues[i + 1]!.start;
  }
  return cues;
}

const withSpeaker = (c: Cue) => (c.speaker ? `${c.speaker}: ${c.text}` : c.text);

export function toSrt(segments: TranscriptSegmentDto[]): string {
  return (
    buildCues(segments)
      .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${withSpeaker(c)}\n`)
      .join('\n')
  );
}

/** WebVTT treats `&`, `<` as markup, so cue text is escaped. */
const vttEscape = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function toVtt(segments: TranscriptSegmentDto[]): string {
  const body = buildCues(segments)
    .map((c) => `${vttTime(c.start)} --> ${vttTime(c.end)}\n${vttEscape(withSpeaker(c))}\n`)
    .join('\n');
  return `WEBVTT\n\n${body}`;
}

/** Plain text, one paragraph per segment, with a timestamp so a reader can find the place in the video. */
export function toText(segments: TranscriptSegmentDto[]): string {
  return segments
    .map((s) => {
      const p = parts(s.start);
      const stamp = `${p.h ? `${p.h}:${pad(p.m)}` : p.m}:${pad(p.s)}`;
      return `[${stamp}] ${s.speaker ? `${s.speaker}: ` : ''}${s.text}`;
    })
    .join('\n\n');
}

export function formatTranscript(format: ExportFormat, segments: TranscriptSegmentDto[]): string {
  switch (format) {
    case 'srt':
      return toSrt(segments);
    case 'vtt':
      return toVtt(segments);
    case 'txt':
      return `${toText(segments)}\n`;
  }
}
