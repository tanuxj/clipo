import type { UploadMode, UploadStatus, VideoStatus } from '@clipo/shared-types';

/** Internal upload view: joins the upload session with its video. Never sent to clients as-is. */
export interface UploadRecord {
  uploadId: string;
  workspaceId: string;
  videoId: string;
  projectId: string;
  uploadedBy: string | null;
  fileName: string;
  sizeBytes: number;
  contentType: string;
  storageKey: string;
  mode: UploadMode;
  storageUploadId: string | null;
  partSize: number | null;
  partCount: number | null;
  status: UploadStatus;
  expiresAt: Date;
  updatedAt: Date;
}

export interface VideoRecord {
  id: string;
  workspaceId: string;
  projectId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  storageKey: string;
  status: VideoStatus;
}
