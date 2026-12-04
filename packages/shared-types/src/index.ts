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
  /** Where the video is in the processing pipeline (separate from the upload status above). */
  processingStatus: ProcessingStatus;
  /** 0-100 across the whole pipeline. */
  processingProgress: number;
  /** Actionable reason when processingStatus is FAILED. */
  processingError: ProcessingErrorDto | null;
  durationSeconds: number | null;
}

// ---- Processing pipeline (spec section 7: ingestion, metadata, audio) -------------
export const PROCESSING_STATUSES = ['NOT_STARTED', 'QUEUED', 'PROCESSING', 'READY', 'FAILED', 'CANCELLED'] as const;
export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

/** Stages implemented so far, in order. Later phases append (transcription, scenes, ...). */
export const PIPELINE_STAGES = ['metadata', 'audio', 'transcription', 'scenes', 'visual-analysis', 'highlights'] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export interface ProcessingErrorDto {
  code: string;
  message: string;
  stage: PipelineStage | null;
  /** True when retrying could help (a plan limit or a transient fault) rather than a bad file. */
  retryable: boolean;
}

export interface ProcessingStageDto {
  stage: PipelineStage;
  status: JobStatus | 'WAITING';
  progress: number;
  attempt: number;
  maxAttempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: { code: string; message: string } | null;
}

export interface VideoMetadataDto {
  durationSeconds: number;
  container: string;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  bitrate: number | null;
  rotation: number;
  videoCodec: string | null;
  audioCodec: string | null;
  audioChannels: number | null;
  audioSampleRate: number | null;
  hasAudio: boolean;
  sizeBytes: number;
}

export interface AudioArtifactDto {
  index: number;
  /** Where this audio begins in the original (includes the lead-in overlap). */
  startSeconds: number;
  durationSeconds: number;
  /** The part of the video this chunk is responsible for; neighbouring chunks overlap outside it. */
  ownedStartSeconds: number;
  ownedEndSeconds: number;
  sizeBytes: number;
  format: string;
  sampleRate: number;
  channels: number;
}

export interface ProcessingEventDto {
  id: string;
  stage: PipelineStage | null;
  type: string;
  message: string;
  createdAt: string;
}

/** One recognised word. Times are seconds from the start of the ORIGINAL video, never chunk-relative. */
export interface TranscriptWordDto {
  /** The word as recognised (punctuation attached by the provider is kept). */
  t: string;
  /** Start / end in seconds. */
  s: number;
  e: number;
  /** Recognition confidence 0-1, when the provider reports one. */
  c: number | null;
  /** 'e' for a non-speech sound such as (laughter); absent for words. */
  k?: 'e';
}

export interface TranscriptSegmentDto {
  index: number;
  start: number;
  end: number;
  /** Null when speaker labels are unavailable or unreliable for this video. */
  speaker: string | null;
  text: string;
  words: TranscriptWordDto[];
}

export interface TranscriptSummaryDto {
  language: string | null;
  languageProbability: number | null;
  wordCount: number;
  segmentCount: number;
  durationSeconds: number;
  /** Speaker labels are only trustworthy when the audio went to the provider as ONE chunk. */
  speakerLabels: boolean;
  speakerCount: number;
  provider: string;
  model: string;
  createdAt: string;
}

export interface TranscriptDto {
  videoId: string;
  summary: TranscriptSummaryDto;
  segments: TranscriptSegmentDto[];
  /** Offset to pass for the next page, or null at the end. */
  nextOffset: number | null;
}

// ---- Scenes, frames and visual analysis (spec section 7, stages 5-6) ------------------
export const CONTENT_TYPES = ['talking_head', 'screen_share', 'slides', 'whiteboard', 'product', 'b_roll', 'text_graphic', 'other'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];
export const SPEAKER_POSITIONS = ['left', 'center', 'right', 'multiple', 'none'] as const;
export const VERTICAL_CROP_RATINGS = ['good', 'risky', 'poor'] as const;

/** Structured, validated result of a vision model looking at one frame. Never free-form model output. */
export interface FrameAnalysisDto {
  contentType: ContentType;
  peopleCount: number;
  speakerPosition: (typeof SPEAKER_POSITIONS)[number];
  subject: string;
  hasOnScreenText: boolean;
  /** Whether a 9:16 crop of this frame is likely to work. */
  verticalCrop: (typeof VERTICAL_CROP_RATINGS)[number];
  verticalCropReason: string;
}

/** A face candidate: a box in 0-1 coordinates of the frame (x, y = top-left). Frontal faces only. */
export interface FaceBoxDto {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FrameDto {
  id: string;
  index: number;
  /** 'SCENE_KEY' is a scene's representative frame; 'SAMPLE' is an extra frame inside a long scene. */
  kind: 'SCENE_KEY' | 'SAMPLE';
  /** Seconds from the start of the original video. */
  timestamp: number;
  width: number;
  height: number;
  /** Short-lived signed URL of the JPEG. */
  url: string;
  faces: FaceBoxDto[];
  sharpness: number;
  brightness: number;
  /** Chosen for visual analysis (a small, spread-out subset; not every frame goes to a model). */
  selected: boolean;
  analysis: FrameAnalysisDto | null;
  analysisError: string | null;
}

export interface SceneDto {
  index: number;
  start: number;
  end: number;
  frames: FrameDto[];
}

export interface ScenesSummaryDto {
  sceneCount: number;
  frameCount: number;
  framesWithFaces: number;
  selectedCount: number;
  analyzedCount: number;
  analysisProvider: string | null;
  analysisModel: string | null;
}

export interface ScenesDto {
  videoId: string;
  summary: ScenesSummaryDto;
  scenes: SceneDto[];
  nextOffset: number | null;
}

// ---- Highlights (spec section 7, stages 7-9) ------------------------------------
export const HIGHLIGHT_CATEGORIES = ['hook', 'educational', 'opinion', 'funny', 'emotional', 'takeaway', 'story', 'other'] as const;
export type HighlightCategory = (typeof HIGHLIGHT_CATEGORIES)[number];

export const HIGHLIGHT_DIMENSIONS = [
  'hook',
  'emotion',
  'information',
  'context',
  'storytelling',
  'clarity',
  'visual',
  'payoff',
] as const;
export type HighlightDimension = (typeof HIGHLIGHT_DIMENSIONS)[number];

export const HIGHLIGHT_STATUSES = ['SUGGESTED', 'SELECTED', 'DISMISSED'] as const;
export type HighlightStatus = (typeof HIGHLIGHT_STATUSES)[number];

export interface HighlightDimensionScoreDto {
  dimension: HighlightDimension;
  /** 0-10 as judged for this dimension; null when it could not be judged (visual engagement without visual data). */
  score: number | null;
  /** Weight this dimension carries in the total (percent). */
  weight: number;
  reason: string;
}

export interface HighlightDto {
  id: string;
  rank: number;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  title: string;
  hook: string;
  summary: string;
  category: HighlightCategory;
  /** Taken from the transcript by the server, never from the model. */
  excerpt: string;
  /** 0-100 prioritisation aid. It is not a prediction of how a clip will perform. */
  score: number;
  dimensions: HighlightDimensionScoreDto[];
  status: HighlightStatus;
}

export interface HighlightsSummaryDto {
  candidateCount: number;
  selectedCount: number;
  scoringVersion: string;
  model: string;
  provider: string;
  /** Sections of the transcript the model looked at, and how many of them it could not answer for. */
  sectionCount: number;
  failedSectionCount: number;
  proposedCount: number;
  /** Why proposals were dropped, e.g. { quote_not_found: 2 }. */
  rejected: Record<string, number>;
  /** Plain-language explanation shown when fewer than three suitable moments exist. */
  note: string | null;
}

export interface HighlightsDto {
  videoId: string;
  summary: HighlightsSummaryDto;
  highlights: HighlightDto[];
}

export interface VideoProcessingDto {
  videoId: string;
  status: ProcessingStatus;
  progress: number;
  /** Current run number; a retry starts a new run. */
  run: number;
  error: ProcessingErrorDto | null;
  stages: ProcessingStageDto[];
  metadata: VideoMetadataDto | null;
  audio: AudioArtifactDto[];
  /** Present once transcription has finished. */
  transcript: TranscriptSummaryDto | null;
  /** Present once scene detection has finished. */
  scenes: ScenesSummaryDto | null;
  /** Present once highlight detection has finished. */
  highlights: HighlightsSummaryDto | null;
  events: ProcessingEventDto[];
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

// ---- Billing ----------------------------------------------------------------
/** There is no free tier: every plan is paid. */
export const PLAN_CODES = ['basic', 'pro', 'agency'] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

export const BILLING_INTERVALS = ['MONTH', 'YEAR'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export type ExportQuality = '720p' | '1080p' | '4k';

/** `null` means unlimited. */
export interface PlanLimitsDto {
  processingMinutes: number | null;
  projects: number | null;
  exportQuality: ExportQuality;
  brandKits: number | null;
  teamMembers: number | null;
  storageGb: number | null;
}

export interface PlanPriceDto {
  interval: BillingInterval;
  /** Integer minor units (cents). */
  amountMinor: number;
  currency: string;
  /** False until the provider product for this price is configured; checkout is refused meanwhile. */
  available: boolean;
}

export interface PlanDto {
  code: PlanCode;
  name: string;
  description: string;
  limits: PlanLimitsDto;
  prices: PlanPriceDto[];
}

export const SUBSCRIPTION_STATUSES = [
  'PENDING',
  'ACTIVE',
  'PAST_DUE',
  'ON_HOLD',
  'PAUSED',
  'CANCELLED',
  'FAILED',
  'EXPIRED',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export interface SubscriptionDto {
  id: string;
  planCode: PlanCode;
  planName: string;
  interval: BillingInterval;
  status: SubscriptionStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  /** True when the plan will end at the close of the paid period. */
  cancelAtPeriodEnd: boolean;
  createdAt: string;
}

export interface UsageMeterDto {
  used: number;
  /** Held for work that has started but is not yet settled. */
  reserved: number;
  limit: number | null;
}

export interface BillingOverviewDto {
  /** False when no payment provider is configured on the server. */
  configured: boolean;
  subscription: SubscriptionDto | null;
  /** Whether paid features (new projects, uploads, processing) are currently allowed. */
  entitled: boolean;
  plan: PlanDto | null;
  usage: {
    processingMinutes: UsageMeterDto;
    projects: UsageMeterDto;
    storageBytes: UsageMeterDto;
    teamMembers: UsageMeterDto;
  };
  /** Start/end of the current billing period that usage is counted against. */
  periodStart: string | null;
  periodEnd: string | null;
  /** True while a checkout the user started has not yet been confirmed by the provider. */
  checkoutPending: boolean;
}

export type PaymentRecordStatus = 'SUCCEEDED' | 'FAILED' | 'PROCESSING' | 'CANCELLED' | 'PENDING';

export interface PaymentDto {
  id: string;
  status: PaymentRecordStatus;
  amountMinor: number;
  refundedMinor: number;
  currency: string;
  createdAt: string;
  /** Whether an invoice/receipt can be downloaded. */
  hasInvoice: boolean;
}

// ---- Media ------------------------------------------------------------------
export const ASPECT_RATIOS = {
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '16:9': { width: 1920, height: 1080 },
} as const;
export type AspectRatio = keyof typeof ASPECT_RATIOS;

// ---- Clips (phase 9) --------------------------------------------------------
export const CAPTION_PRESETS = ['minimal', 'bold', 'podcast', 'highlighted', 'karaoke', 'clean'] as const;
export type CaptionPreset = (typeof CAPTION_PRESETS)[number];
export const CLIP_STATUSES = ['DRAFT', 'QUEUED', 'PROCESSING', 'RETRYING', 'COMPLETED', 'FAILED', 'CANCELLED'] as const;
export type ClipStatus = (typeof CLIP_STATUSES)[number];
export const CLIP_FIT_MODES = ['fill', 'blur'] as const;
export type ClipFit = (typeof CLIP_FIT_MODES)[number];
export const CAPTION_POSITIONS = ['bottom', 'middle', 'top'] as const;
export type CaptionPosition = (typeof CAPTION_POSITIONS)[number];

export interface CaptionWordDto {
  /** Word text. */
  w: string;
  /** Start and end, in seconds from the start of the clip. */
  s: number;
  e: number;
}
export interface CaptionCueDto {
  start: number;
  end: number;
  text: string;
  words: CaptionWordDto[];
}
export interface CaptionSettingsDto {
  enabled: boolean;
  preset: CaptionPreset;
  position: CaptionPosition;
}
export interface ClipOutputDto {
  sizeBytes: number;
  width: number;
  height: number;
  durationSeconds: number;
}
export interface ClipDto {
  id: string;
  videoId: string;
  highlightId: string | null;
  title: string;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  aspect: AspectRatio;
  fit: ClipFit;
  /** Horizontal centre of the crop window, 0..1, or null for automatic. */
  centerX: number | null;
  captions: CaptionSettingsDto;
  cues: CaptionCueDto[];
  status: ClipStatus;
  progress: number;
  /** What the automatic framing did, e.g. no_face_data, faces_spread. Empty when nothing needs attention. */
  warnings: string[];
  error: { code: string; message: string } | null;
  output: ClipOutputDto | null;
  createdAt: string;
  updatedAt: string;
}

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
