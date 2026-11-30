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
