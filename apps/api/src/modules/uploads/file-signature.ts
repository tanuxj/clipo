import { VIDEO_FORMATS, type VideoExtension } from '@clipo/shared-types';

/** How many leading bytes are needed to recognise every supported container. */
export const SIGNATURE_BYTES = 16;

/**
 * Checks the first bytes of an uploaded object against its claimed format. A file
 * name or Content-Type is only a claim; the bytes are what the processing pipeline will
 * actually parse.
 *   MP4 / MOV / M4V: an ISO base-media "ftyp" box at offset 4
 *   MKV / WebM:      the EBML magic 1A 45 DF A3
 */
export function matchesVideoSignature(extension: VideoExtension, head: Buffer): boolean {
  const kind = VIDEO_FORMATS[extension].signature;
  if (kind === 'ftyp') {
    return head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp';
  }
  return head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
}
