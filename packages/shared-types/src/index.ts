/**
 * Contracts shared by every TypeScript app. Keep this package dependency-free.
 * Python workers mirror these values in apps/ai-service/app/core/constants.py.
 */

// ---- Processing job state machine (spec §4) --------------------------------
export const JOB_STATUSES = [
  'PENDING',
  'QUEUED',
  'PROCESSING',
  'RETRYING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Allowed transitions. Anything not listed is illegal. */
export const JOB_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  PENDING: ['QUEUED', 'CANCELLED'],
  QUEUED: ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['COMPLETED', 'RETRYING', 'FAILED', 'CANCELLED'],
  RETRYING: ['QUEUED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return JOB_TRANSITIONS[from].includes(to);
}

// ---- Queue stages (spec §15) ------------------------------------------------
export const QUEUE_STAGES = [
  'ingestion',
  'metadata',
  'audio',
  'transcription',
  'scenes',
  'frames',
  'visual-analysis',
  'highlights',
  'clip-generation',
  'rendering',
  'thumbnails',
  'publishing',
  'scheduled-publishing',
  'cleanup',
] as const;
export type QueueStage = (typeof QUEUE_STAGES)[number];

// ---- Tenancy ---------------------------------------------------------------
export const WORKSPACE_ROLES = ['OWNER', 'ADMIN', 'EDITOR', 'VIEWER'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export const ROLE_RANK: Readonly<Record<WorkspaceRole, number>> = {
  VIEWER: 1,
  EDITOR: 2,
  ADMIN: 3,
  OWNER: 4,
};

export function hasRoleAtLeast(role: WorkspaceRole, minimum: WorkspaceRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

/** Roles that can be assigned through the members API (ownership transfer is a separate flow). */
export const ASSIGNABLE_ROLES = ['ADMIN', 'EDITOR', 'VIEWER'] as const satisfies readonly WorkspaceRole[];
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

// ---- DTOs returned by the API ---------------------------------------------
export interface UserDto {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  createdAt: string;
}

export interface WorkspaceDto {
  id: string;
  name: string;
  slug: string;
  /** The requesting user's role in this workspace. */
  role: WorkspaceRole;
  createdAt: string;
}

export interface WorkspaceMemberDto {
  userId: string;
  name: string;
  email: string;
  role: WorkspaceRole;
  joinedAt: string;
}

export interface AuthSessionDto {
  user: UserDto;
  workspaces: WorkspaceDto[];
}

// ---- Projects, videos and uploads ------------------------------------------
export interface ProjectDto {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  videoCount: number;
  createdAt: string;
  updatedAt: string;
}

export const VIDEO_STATUSES = ['UPLOADING', 'UPLOADED', 'FAILED', 'CANCELLED'] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export interface SourceVideoDto {
  id: string;
  workspaceId: string;
  projectId: string;
  projectName: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  status: VideoStatus;
  errorMessage: string | null;
  createdAt: string;
  uploadedAt: string | null;
}

export const UPLOAD_STATUSES = ['INITIATED', 'FINALIZING', 'COMPLETED', 'ABORTED', 'FAILED'] as const;
export type UploadStatus = (typeof UPLOAD_STATUSES)[number];
export type UploadMode = 'SINGLE' | 'MULTIPART';

export interface UploadSessionDto {
  uploadId: string;
  videoId: string;
  projectId: string;
  fileName: string;
  sizeBytes: number;
  contentType: string;
  mode: UploadMode;
  status: UploadStatus;
  /** Multipart only. */
  partSize: number | null;
  partCount: number | null;
  /** Parts already stored (multipart); lets an interrupted upload resume. */
  uploadedParts: { partNumber: number; size: number }[];
  expiresAt: string;
}

export interface UploadUrlsDto {
  /** SINGLE mode: the one presigned PUT URL. */
  uploadUrl?: string;
  /** MULTIPART mode: presigned PUT URL per requested part. */
  parts?: { partNumber: number; url: string }[];
  /** Headers the browser must send exactly as given when PUTting. */
  headers: Record<string, string>;
  expiresInSeconds: number;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

/** Allowed source formats. The server also verifies file signatures after upload. */
export const VIDEO_FORMATS = {
  mp4: { contentType: 'video/mp4', signature: 'ftyp' },
  m4v: { contentType: 'video/x-m4v', signature: 'ftyp' },
  mov: { contentType: 'video/quicktime', signature: 'ftyp' },
  mkv: { contentType: 'video/x-matroska', signature: 'ebml' },
  webm: { contentType: 'video/webm', signature: 'ebml' },
} as const;
export type VideoExtension = keyof typeof VIDEO_FORMATS;

export function videoExtensionOf(fileName: string): VideoExtension | null {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  return ext in VIDEO_FORMATS ? (ext as VideoExtension) : null;
}

// ---- Media ------------------------------------------------------------------
export const ASPECT_RATIOS = {
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '16:9': { width: 1920, height: 1080 },
} as const;
export type AspectRatio = keyof typeof ASPECT_RATIOS;

// ---- API envelope -----------------------------------------------------------
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export interface ApiSuccessBody<T> {
  data: T;
  meta?: Record<string, unknown>;
}

export interface ReadinessReport {
  status: 'ok' | 'degraded';
  checks: Record<string, { status: 'ok' | 'fail'; latencyMs: number; error?: string }>;
}
