import { z } from 'zod';
import { CONTENT_TYPES, SPEAKER_POSITIONS, VERTICAL_CROP_RATINGS, type FrameAnalysisDto } from '@clipo/shared-types';

/**
 * Pure rules for scenes, frames and analysis (spec section 7, stages 5-6). Everything a worker or a model reports is
 * untrusted: it is validated here, never repaired, and never executed.
 */

export const MAX_SCENES = 5000;
export const MAX_FACES_PER_FRAME = 30;

const finite = z.number().refine(Number.isFinite, 'must be a finite number');

export const faceSchema = z.object({
  x: finite.refine((n) => n >= 0 && n <= 1),
  y: finite.refine((n) => n >= 0 && n <= 1),
  w: finite.refine((n) => n > 0 && n <= 1),
  h: finite.refine((n) => n > 0 && n <= 1),
});

export const sceneInputSchema = z.object({ start: finite, end: finite });

export const frameInputSchema = z.object({
  index: z.number().int().min(0),
  sceneIndex: z.number().int().min(0),
  kind: z.enum(['SCENE_KEY', 'SAMPLE']),
  timestamp: finite.refine((n) => n >= 0),
  width: z.number().int().min(16).max(8192),
  height: z.number().int().min(16).max(8192),
  sizeBytes: z.number().int().min(1),
  sharpness: finite.refine((n) => n >= 0),
  brightness: finite.refine((n) => n >= 0 && n <= 255),
  faces: z.array(faceSchema).max(MAX_FACES_PER_FRAME),
});

export const scenesResultSchema = z.object({
  scenes: z.array(sceneInputSchema).min(1).max(MAX_SCENES),
  frames: z.array(frameInputSchema).min(1),
});
export type ScenesResult = z.infer<typeof scenesResultSchema>;
export type FrameInput = z.infer<typeof frameInputSchema>;

export class InvalidScenesError extends Error {}

/** Seconds of slack for timestamps that were rounded on the worker side. */
const TOLERANCE = 0.25;

/**
 * Checks a worker's scenes and frames against the real duration and returns scenes snapped into an exact tiling of
 * [0, duration]: the first scene starts at 0, each starts where the previous ended, the last ends at the duration.
 * Rejects (rather than repairs) anything inconsistent: a scene detector that skipped half the video is a failure.
 */
export function validateScenes(result: ScenesResult, durationSeconds: number, maxFrames: number): { scenes: { start: number; end: number }[]; frames: FrameInput[] } {
  const { scenes, frames } = result;
  if (frames.length > maxFrames) throw new InvalidScenesError(`too many frames (${frames.length} > ${maxFrames})`);

  let cursor = 0;
  const snapped: { start: number; end: number }[] = [];
  for (const [i, s] of scenes.entries()) {
    if (s.end <= s.start) throw new InvalidScenesError(`scene ${i} is empty`);
    if (Math.abs(s.start - cursor) > TOLERANCE) throw new InvalidScenesError(`scene ${i} does not start where the previous one ended`);
    const end = i === scenes.length - 1 ? durationSeconds : s.end;
    if (i === scenes.length - 1 && Math.abs(s.end - durationSeconds) > Math.max(TOLERANCE, durationSeconds * 0.01)) {
      throw new InvalidScenesError('scenes do not cover the whole video');
    }
    if (end <= cursor) throw new InvalidScenesError(`scene ${i} is empty`);
    snapped.push({ start: round3(cursor), end: round3(end) });
    cursor = end;
  }
  if (Math.abs(cursor - durationSeconds) > 0.001) throw new InvalidScenesError('scenes do not cover the whole video');

  const seen = new Set<number>();
  let previous = -Infinity;
  const ordered = [...frames].sort((a, b) => a.index - b.index);
  ordered.forEach((f, position) => {
    if (f.index !== position) throw new InvalidScenesError('frame indexes must be 0..n-1 with no gaps');
    if (seen.has(f.index)) throw new InvalidScenesError('duplicate frame index');
    seen.add(f.index);
    const scene = snapped[f.sceneIndex];
    if (!scene) throw new InvalidScenesError(`frame ${f.index} points at a scene that does not exist`);
    if (f.timestamp < scene.start - TOLERANCE || f.timestamp > scene.end + TOLERANCE) {
      throw new InvalidScenesError(`frame ${f.index} lies outside its scene`);
    }
    if (f.timestamp > durationSeconds + TOLERANCE) throw new InvalidScenesError(`frame ${f.index} is past the end of the video`);
    if (f.timestamp + 1e-6 < previous) throw new InvalidScenesError('frames must be in time order');
    previous = f.timestamp;
    for (const face of f.faces) {
      if (face.x + face.w > 1.01 || face.y + face.h > 1.01) throw new InvalidScenesError(`frame ${f.index} has a face box outside the picture`);
    }
  });
  return { scenes: snapped, frames: ordered };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

// ---- choosing frames for visual analysis -----------------------------------------------

export interface FrameCandidate {
  index: number;
  timestamp: number;
  kind: 'SCENE_KEY' | 'SAMPLE';
  sharpness: number;
  brightness: number;
  faces: number;
}

/** Too dark or blown out to tell a model anything. */
const MIN_BRIGHTNESS = 15;
const MAX_BRIGHTNESS = 240;

/**
 * Picks at most `max` frames to send to a vision model. The spec says not to send every frame, so the choice is
 * deterministic and cheap: the timeline is split into `max` equal buckets (so coverage is even instead of bunching up
 * where scenes change fast) and each bucket contributes its best frame. "Best" prefers a usable exposure (not nearly black
 * or blown out), then one with faces, then a scene's key frame, then the sharper picture.
 *
 * Sharpness is NOT used to rule a frame out. The Laplacian variance cannot tell a blurry shot from a flat one, and flat
 * pictures are often the content that matters (slides, a whiteboard, a screen share on a white page). It only breaks ties.
 */
export function selectFramesForAnalysis(frames: FrameCandidate[], max: number, durationSeconds: number): number[] {
  if (max <= 0 || frames.length === 0) return [];
  const usable = (f: FrameCandidate) => f.brightness >= MIN_BRIGHTNESS && f.brightness <= MAX_BRIGHTNESS;
  /** Usable first, then faces, then a scene's key frame, then sharpness; ties go to the earlier frame. */
  const better = (a: FrameCandidate, b: FrameCandidate): boolean => {
    const ra = [usable(a) ? 1 : 0, a.faces > 0 ? 1 : 0, a.kind === 'SCENE_KEY' ? 1 : 0, a.sharpness];
    const rb = [usable(b) ? 1 : 0, b.faces > 0 ? 1 : 0, b.kind === 'SCENE_KEY' ? 1 : 0, b.sharpness];
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! > rb[i]!;
    return a.index < b.index;
  };
  // A video with nothing usable (all black, say) still gets one frame analysed rather than none.
  const fallback = () => [[...frames].sort((a, b) => b.sharpness - a.sharpness || a.index - b.index)[0]!.index];

  if (frames.length <= max) {
    const ok = frames.filter(usable).map((f) => f.index);
    return ok.length ? ok.sort((a, b) => a - b) : fallback();
  }

  const buckets = new Map<number, FrameCandidate>();
  const span = Math.max(durationSeconds, 1e-6);
  for (const f of frames) {
    const slot = Math.min(max - 1, Math.max(0, Math.floor((f.timestamp / span) * max)));
    const current = buckets.get(slot);
    if (!current || better(f, current)) buckets.set(slot, f);
  }
  const picked = [...buckets.values()].filter(usable).map((f) => f.index);
  return picked.length ? picked.sort((a, b) => a - b) : fallback();
}

// ---- model output ------------------------------------------------------------------------

/** Control characters and bidi overrides have no place in text a model wrote about a picture. */
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();

const text = (max: number) => z.string().transform(clean).pipe(z.string().min(0).max(max));

export const frameAnalysisSchema = z.object({
  contentType: z.enum(CONTENT_TYPES),
  peopleCount: z.number().int().min(0).max(50),
  speakerPosition: z.enum(SPEAKER_POSITIONS),
  subject: text(200),
  hasOnScreenText: z.boolean(),
  verticalCrop: z.enum(VERTICAL_CROP_RATINGS),
  verticalCropReason: text(240),
}) satisfies z.ZodType<FrameAnalysisDto>;
