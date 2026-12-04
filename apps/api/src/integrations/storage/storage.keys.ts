import { videoExtensionOf, type VideoExtension } from '@clipo/shared-types';

/**
 * Object key layout (spec section 8):
 *   workspaces/{workspaceId}/projects/{projectId}/originals/{videoId}.{ext}
 *
 * Keys are built only from server-generated UUIDs and a whitelisted extension.
 * The user's file name is stored in the database and never becomes part of a key,
 * so there is nothing to traverse or collide on.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(label: string, value: string): void {
  if (!UUID.test(value)) throw new Error(`Invalid ${label} for storage key`);
}

export function projectPrefix(workspaceId: string, projectId: string): string {
  assertUuid('workspaceId', workspaceId);
  assertUuid('projectId', projectId);
  return `workspaces/${workspaceId}/projects/${projectId}/`;
}

export function originalVideoKey(
  workspaceId: string,
  projectId: string,
  videoId: string,
  extension: VideoExtension,
): string {
  assertUuid('videoId', videoId);
  return `${projectPrefix(workspaceId, projectId)}originals/${videoId}.${extension}`;
}

/** Prefix of a video's extracted audio. Pass `run` to address one pipeline run only. */
export function audioPrefix(workspaceId: string, projectId: string, videoId: string, run?: number): string {
  assertUuid('videoId', videoId);
  const base = `${projectPrefix(workspaceId, projectId)}audio/${videoId}/`;
  if (run === undefined) return base;
  if (!Number.isInteger(run) || run < 1) throw new Error('Invalid run');
  return `${base}run-${run}/`;
}

/** Prefix of a video's extracted frames. Pass `run` to address one pipeline run only. */
export function framesPrefix(workspaceId: string, projectId: string, videoId: string, run?: number): string {
  assertUuid('videoId', videoId);
  const base = `${projectPrefix(workspaceId, projectId)}frames/${videoId}/`;
  if (run === undefined) return base;
  if (!Number.isInteger(run) || run < 1) throw new Error('Invalid run');
  return `${base}run-${run}/`;
}

export function frameKey(workspaceId: string, projectId: string, videoId: string, run: number, index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new Error('Invalid frame index');
  return `${framesPrefix(workspaceId, projectId, videoId, run)}frame-${String(index).padStart(4, '0')}.jpg`;
}

/** Extracted audio chunk. The run number keeps a retry from overwriting objects another run may still reference. */
export function audioChunkKey(
  workspaceId: string,
  projectId: string,
  videoId: string,
  run: number,
  index: number,
): string {
  assertUuid('videoId', videoId);
  if (!Number.isInteger(run) || run < 1 || !Number.isInteger(index) || index < 0) throw new Error('Invalid audio chunk position');
  return `${projectPrefix(workspaceId, projectId)}audio/${videoId}/run-${run}/chunk-${String(index).padStart(4, '0')}.flac`;
}

/** Prefix of every rendered clip of a video; removed with the video. */
export function clipsPrefix(workspaceId: string, projectId: string, videoId: string): string {
  assertUuid('videoId', videoId);
  return `${projectPrefix(workspaceId, projectId)}clips/${videoId}/`;
}

/** One render of one clip. The run number means a new render never overwrites a verified output. */
export function clipKey(workspaceId: string, projectId: string, videoId: string, clipId: string, run: number): string {
  assertUuid('clipId', clipId);
  if (!Number.isInteger(run) || run < 1) throw new Error('Invalid run');
  return `${clipsPrefix(workspaceId, projectId, videoId)}${clipId}/render-${run}.mp4`;
}

/** Cleans a user-supplied file name for display: drops any path, control chars and excess length. */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (cleaned.length <= 255) return cleaned;
  const ext = cleaned.includes('.') ? cleaned.slice(cleaned.lastIndexOf('.')) : '';
  return cleaned.slice(0, 255 - ext.length) + ext;
}

export { videoExtensionOf };
