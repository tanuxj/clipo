import { z } from 'zod';
import {
  ASPECT_RATIOS,
  CAPTION_POSITIONS,
  CAPTION_PRESETS,
  type AspectRatio,
  type CaptionCueDto,
  type CaptionPreset,
  type CaptionSettingsDto,
  type CaptionWordDto,
  type ClipFit,
} from '@clipo/shared-types';

/**
 * Pure rules for clips (spec section 7, stages 10-12): turning transcript words into caption cues, editing cues,
 * choosing the crop, and writing ASS/SRT/VTT. No I/O, so every rule can be tested with hand-made data.
 * Times in cues and words are seconds from the START OF THE CLIP.
 */

export const MAX_CUES = 400;
export const MAX_CUE_CHARS = 200;
const MAX_WORDS_PER_CUE = 7;
const MAX_CUE_SECONDS = 3.2;
const GAP_BREAK_SECONDS = 0.8;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‎‏‪-‮⁦-⁩]/g;

/** Plain, single-line text: no control or bidi characters, collapsed whitespace. */
export function cleanCueText(raw: string): string {
  return raw.replace(CONTROL_AND_BIDI, '').replace(/\s+/g, ' ').trim();
}

export interface SourceWord {
  t: string;
  s: number;
  e: number;
  k?: 'e';
}

/** Splits a cue's text into words and spreads them evenly over the cue; used when an edit changes the word count. */
export function evenWords(text: string, start: number, end: number): CaptionWordDto[] {
  const parts = text.split(' ').filter(Boolean);
  if (parts.length === 0) return [];
  const step = (end - start) / parts.length;
  return parts.map((w, i) => ({ w, s: round3(start + i * step), e: round3(start + (i + 1) * step) }));
}

/**
 * Words that fall in [startSeconds, endSeconds) of the source (decided by each word's midpoint), grouped into short
 * readable cues. Sound annotations such as "(laughter)" are not captioned.
 */
export function buildCues(words: SourceWord[], startSeconds: number, endSeconds: number): CaptionCueDto[] {
  const duration = endSeconds - startSeconds;
  const inRange: CaptionWordDto[] = [];
  for (const w of words) {
    if (w.k === 'e') continue;
    const text = cleanCueText(w.t);
    if (!text) continue;
    const mid = (w.s + w.e) / 2;
    if (mid < startSeconds || mid >= endSeconds) continue;
    const s = Math.min(duration, Math.max(0, w.s - startSeconds));
    const e = Math.min(duration, Math.max(s + 0.01, w.e - startSeconds));
    inRange.push({ w: text, s: round3(s), e: round3(e) });
  }
  const cues: CaptionCueDto[] = [];
  let current: CaptionWordDto[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const start = current[0]!.s;
    const end = Math.max(current[current.length - 1]!.e, start + 0.1);
    cues.push({ start, end: round3(end), text: current.map((x) => x.w).join(' '), words: current });
    current = [];
  };
  for (const word of inRange) {
    const last = current[current.length - 1];
    if (last) {
      const gap = word.s - last.e;
      const sentenceEnd = /[.!?…]["')\]]?$/.test(last.w) && current.length >= 3;
      if (current.length >= MAX_WORDS_PER_CUE || word.e - current[0]!.s > MAX_CUE_SECONDS || gap > GAP_BREAK_SECONDS || sentenceEnd) flush();
    }
    current.push(word);
  }
  flush();
  return cues.slice(0, MAX_CUES);
}

const finite = z.number().refine(Number.isFinite, 'must be a finite number');
export const cueEditSchema = z.object({
  start: finite,
  end: finite,
  text: z.string().max(MAX_CUE_CHARS * 2),
});
export type CueEdit = z.infer<typeof cueEditSchema>;

export class InvalidCuesError extends Error {}

/**
 * Applies a person's edited cues. Text is cleaned; an unchanged word count keeps the per-word timing (so karaoke
 * stays in sync), a changed one spreads the words evenly over the cue. Cues must be in order, not overlap, and sit
 * inside the clip. Editing captions never calls the speech provider.
 */
export function applyCueEdits(edits: CueEdit[], previous: CaptionCueDto[], clipDuration: number): CaptionCueDto[] {
  if (edits.length > MAX_CUES) throw new InvalidCuesError(`A clip can have at most ${MAX_CUES} caption lines.`);
  const out: CaptionCueDto[] = [];
  let lastEnd = 0;
  for (const edit of edits) {
    const text = cleanCueText(edit.text);
    if (!text) continue; // an emptied line is a deleted line
    if (text.length > MAX_CUE_CHARS) throw new InvalidCuesError(`A caption line can have at most ${MAX_CUE_CHARS} characters.`);
    const start = round3(edit.start);
    const end = round3(edit.end);
    if (start < 0 || end > clipDuration + 0.001 || end - start < 0.1) throw new InvalidCuesError('A caption line must last at least 0.1 s and stay inside the clip.');
    if (start < lastEnd - 0.001) throw new InvalidCuesError('Caption lines must be in order and must not overlap.');
    const before = previous.find((p) => Math.abs(p.start - start) < 0.001 && Math.abs(p.end - end) < 0.001);
    const same = before && before.text.split(' ').length === text.split(' ').length;
    const words = same ? before!.words.map((w, i) => ({ ...w, w: text.split(' ')[i]! })) : evenWords(text, start, end);
    out.push({ start, end: Math.min(end, round3(clipDuration)), text, words });
    lastEnd = end;
  }
  return out;
}

// ---- framing -----------------------------------------------------------------------------------------------------

export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Reframe {
  mode: ClipFit;
  /** Horizontal centre of the crop window as a fraction of the source width. */
  centerX: number;
  warnings: string[];
}

export interface ReframeInput {
  aspect: AspectRatio;
  /** Source size after rotation. */
  sourceWidth: number;
  sourceHeight: number;
  fit: ClipFit;
  manualCenterX: number | null;
  /** Face boxes (fractions of the frame) of the frames that fall inside the clip. */
  facesByFrame: FaceBox[][];
}

const FACE_MARGIN = 0.03;

/**
 * Chooses the crop. A manual choice always wins. Otherwise faces are used if the picture data has any: the window
 * centres on the span of all faces seen in the clip when they fit; when they are spread too far apart nothing is
 * cut off - the clip is shown whole over a blurred copy - and a warning says why. With no face data the window is
 * centred and the result says so, instead of pretending it looked.
 */
export function resolveReframe(input: ReframeInput): Reframe {
  const { aspect, sourceWidth, sourceHeight } = input;
  const target = ASPECT_RATIOS[aspect];
  const targetRatio = target.width / target.height;
  const windowFraction = Math.min(1, (sourceHeight * targetRatio) / sourceWidth);
  const clamp = (c: number) => Math.min(1 - windowFraction / 2, Math.max(windowFraction / 2, c));

  if (input.fit === 'blur') return { mode: 'blur', centerX: 0.5, warnings: [] };
  if (windowFraction >= 0.999) return { mode: 'fill', centerX: 0.5, warnings: [] };
  if (input.manualCenterX !== null) return { mode: 'fill', centerX: round3(clamp(input.manualCenterX)), warnings: [] };

  const faces = input.facesByFrame.flat();
  if (faces.length === 0) return { mode: 'fill', centerX: 0.5, warnings: ['no_face_data'] };
  const left = Math.min(...faces.map((f) => f.x)) - FACE_MARGIN;
  const right = Math.max(...faces.map((f) => f.x + f.w)) + FACE_MARGIN;
  if (right - left > windowFraction) return { mode: 'blur', centerX: 0.5, warnings: ['faces_spread'] };
  return { mode: 'fill', centerX: round3(clamp((left + right) / 2)), warnings: [] };
}

// ---- exports -----------------------------------------------------------------------------------------------------

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

function clock(seconds: number, comma: boolean): string {
  const ms = Math.round(Math.max(0, seconds) * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}${comma ? ',' : '.'}${pad(ms % 1000, 3)}`;
}

export function toSrt(cues: CaptionCueDto[]): string {
  return cues.map((c, i) => `${i + 1}\n${clock(c.start, true)} --> ${clock(c.end, true)}\n${c.text}\n`).join('\n');
}

export function toVtt(cues: CaptionCueDto[]): string {
  // "-->" and "&" / "<" in cue text have meaning in WebVTT, so they are escaped.
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return 'WEBVTT\n\n' + cues.map((c) => `${clock(c.start, false)} --> ${clock(c.end, false)}\n${esc(c.text)}\n`).join('\n');
}

// ---- ASS (burned-in captions) ------------------------------------------------------------------------------------

function assClock(seconds: number): string {
  const cs = Math.round(Math.max(0, seconds) * 100);
  const h = Math.floor(cs / 360_000);
  const m = Math.floor(cs / 6000) % 60;
  const s = Math.floor(cs / 100) % 60;
  return `${h}:${pad(m)}:${pad(s)}.${pad(cs % 100)}`;
}

/** ASS treats { } and \ as markup; caption text is plain, so those characters are replaced rather than escaped. */
function assText(text: string): string {
  return text.replace(/[{}]/g, '').replace(/\\/g, '/');
}

interface PresetStyle {
  font: string;
  bold: boolean;
  /** Font size as a fraction of the output height. */
  size: number;
  primary: string;
  secondary: string;
  outlineColour: string;
  backColour: string;
  outline: number;
  shadow: number;
  /** 1 = outline + shadow, 3 = opaque box. */
  borderStyle: 1 | 3;
  uppercase: boolean;
  mode: 'plain' | 'highlight' | 'karaoke';
}

// ASS colours are &HAABBGGRR.
const WHITE = '&H00FFFFFF';
const YELLOW = '&H0000E6FF';
const BLACK = '&H00000000';
const PRESETS: Record<CaptionPreset, PresetStyle> = {
  minimal: { font: 'DejaVu Sans', bold: false, size: 0.034, primary: WHITE, secondary: WHITE, outlineColour: BLACK, backColour: '&H80000000', outline: 2, shadow: 0, borderStyle: 1, uppercase: false, mode: 'plain' },
  bold: { font: 'DejaVu Sans', bold: true, size: 0.052, primary: WHITE, secondary: WHITE, outlineColour: BLACK, backColour: '&H80000000', outline: 5, shadow: 1, borderStyle: 1, uppercase: true, mode: 'plain' },
  podcast: { font: 'DejaVu Sans', bold: true, size: 0.036, primary: WHITE, secondary: WHITE, outlineColour: '&H99000000', backColour: '&H99000000', outline: 12, shadow: 0, borderStyle: 3, uppercase: false, mode: 'plain' },
  highlighted: { font: 'DejaVu Sans', bold: true, size: 0.05, primary: WHITE, secondary: WHITE, outlineColour: BLACK, backColour: '&H80000000', outline: 5, shadow: 1, borderStyle: 1, uppercase: true, mode: 'highlight' },
  karaoke: { font: 'DejaVu Sans', bold: true, size: 0.05, primary: YELLOW, secondary: WHITE, outlineColour: BLACK, backColour: '&H80000000', outline: 5, shadow: 1, borderStyle: 1, uppercase: true, mode: 'karaoke' },
  clean: { font: 'DejaVu Sans', bold: false, size: 0.04, primary: WHITE, secondary: WHITE, outlineColour: '&H40000000', backColour: '&H60000000', outline: 1, shadow: 3, borderStyle: 1, uppercase: false, mode: 'plain' },
};

const ALIGNMENT = { bottom: 2, middle: 5, top: 8 } as const;

export function isCaptionPreset(value: string): value is CaptionPreset {
  return (CAPTION_PRESETS as readonly string[]).includes(value);
}

/**
 * Builds the ASS script for burned-in captions at the output size. Returns null when there is nothing to burn in.
 * The script is plain text written to a file next to the render and referenced by relative name, so nothing from it
 * is ever put on a command line.
 */
export function buildAss(cues: CaptionCueDto[], settings: CaptionSettingsDto, width: number, height: number): string | null {
  if (!settings.enabled || cues.length === 0) return null;
  const style = PRESETS[settings.preset];
  const fontSize = Math.round(height * style.size);
  const marginV = Math.round(height * (settings.position === 'middle' ? 0 : 0.08));
  const marginH = Math.round(width * 0.07);
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${style.font},${fontSize},${style.primary},${style.secondary},${style.outlineColour},${style.backColour},${style.bold ? -1 : 0},0,0,0,100,100,0,0,${style.borderStyle},${style.outline},${style.shadow},${ALIGNMENT[settings.position]},${marginH},${marginH},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const casing = (t: string) => (style.uppercase ? t.toUpperCase() : t);
  const lines: string[] = [];
  for (const cue of cues) {
    const words = cue.words.length > 0 ? cue.words : evenWords(cue.text, cue.start, cue.end);
    if (style.mode === 'plain') {
      lines.push(`Dialogue: 0,${assClock(cue.start)},${assClock(cue.end)},Default,,0,0,0,,${assText(casing(cue.text))}`);
    } else if (style.mode === 'karaoke') {
      // \kf sweeps the colour across each word over its duration (centiseconds).
      const body = words.map((w) => `{\\kf${Math.max(1, Math.round((w.e - w.s) * 100))}}${assText(casing(w.w))}`).join(' ');
      lines.push(`Dialogue: 0,${assClock(cue.start)},${assClock(cue.end)},Default,,0,0,0,,${body}`);
    } else {
      // One event per word; the spoken word is coloured, the rest stay white.
      words.forEach((active, i) => {
        const start = i === 0 ? cue.start : active.s;
        const end = i === words.length - 1 ? cue.end : words[i + 1]!.s;
        if (end <= start) return;
        const body = words
          .map((w, j) => (j === i ? `{\\c${YELLOW}}${assText(casing(w.w))}{\\c${style.primary}}` : assText(casing(w.w))))
          .join(' ');
        lines.push(`Dialogue: 0,${assClock(start)},${assClock(end)},Default,,0,0,0,,${body}`);
      });
    }
  }
  return `${header.join('\n')}\n${lines.join('\n')}\n`;
}

export const captionSettingsSchema = z.object({
  enabled: z.boolean(),
  preset: z.enum(CAPTION_PRESETS),
  position: z.enum(CAPTION_POSITIONS),
});

export const DEFAULT_CAPTIONS: CaptionSettingsDto = { enabled: true, preset: 'bold', position: 'bottom' };
