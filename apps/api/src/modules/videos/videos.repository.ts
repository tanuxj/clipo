import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { Page, PipelineStage, ProcessingStatus, SourceVideoDto, UploadMode, UploadStatus, VideoStatus } from '@clipo/shared-types';
import { stageWeights, type StageFlags } from '../processing/processing.plan';
import { escapeLike, offsetOf } from '../../common/utils/pagination';
import type { SourceVideo, VideoUpload } from '../../database/models';
import type { UploadRecord, VideoRecord } from './videos.types';

interface VideoRow {
  id: string;
  workspace_id: string;
  project_id: string;
  project_name: string;
  file_name: string;
  content_type: string;
  size_bytes: string;
  status: VideoStatus;
  error_message: string | null;
  created_at: Date;
  uploaded_at: Date | null;
  processing_status: ProcessingStatus;
  processing_progress: number;
  processing_error_code: string | null;
  processing_error: string | null;
  processing_error_stage: PipelineStage | null;
  processing_error_retryable: boolean;
  duration_seconds: string | null;
}

interface UploadRow {
  upload_id: string;
  workspace_id: string;
  video_id: string;
  project_id: string;
  uploaded_by: string | null;
  file_name: string;
  size_bytes: string;
  content_type: string;
  storage_key: string;
  mode: UploadMode;
  storage_upload_id: string | null;
  part_size: number | null;
  part_count: number | null;
  status: UploadStatus;
  expires_at: Date;
  updated_at: Date;
}

const toVideoDto = (r: VideoRow): SourceVideoDto => ({
  id: r.id,
  workspaceId: r.workspace_id,
  projectId: r.project_id,
  projectName: r.project_name,
  fileName: r.file_name,
  contentType: r.content_type,
  sizeBytes: Number(r.size_bytes), // BIGINT arrives as a string; uploads are capped far below 2^53
  status: r.status,
  errorMessage: r.error_message,
  createdAt: r.created_at.toISOString(),
  uploadedAt: r.uploaded_at ? r.uploaded_at.toISOString() : null,
  processingStatus: r.processing_status,
  processingProgress: r.processing_status === 'READY' ? 100 : r.processing_progress,
  processingError: r.processing_error_code
    ? {
        code: r.processing_error_code,
        message: r.processing_error ?? 'Processing failed.',
        stage: r.processing_error_stage,
        retryable: r.processing_error_retryable,
      }
    : null,
  durationSeconds: r.duration_seconds === null ? null : Number(r.duration_seconds),
});

const toUploadRecord = (r: UploadRow): UploadRecord => ({
  uploadId: r.upload_id,
  workspaceId: r.workspace_id,
  videoId: r.video_id,
  projectId: r.project_id,
  uploadedBy: r.uploaded_by,
  fileName: r.file_name,
  sizeBytes: Number(r.size_bytes),
  contentType: r.content_type,
  storageKey: r.storage_key,
  mode: r.mode,
  storageUploadId: r.storage_upload_id,
  partSize: r.part_size,
  partCount: r.part_count,
  status: r.status,
  expiresAt: r.expires_at,
  updatedAt: r.updated_at,
});

/** The stage weights from processing.plan, as a SQL CASE, so list and detail views agree on progress. */
const stageWeightSql = (flags: StageFlags) =>
  `(CASE j.stage ${Object.entries(stageWeights(flags))
    .map(([stage, weight]) => `WHEN '${stage}' THEN ${weight}`)
    .join(' ')} ELSE 0 END)`;

const videoSelect = (flags: StageFlags) => `
  SELECT v.id, v.workspace_id, v.project_id, p.name AS project_name, v.file_name, v.content_type,
         v.size_bytes, v.status, v.error_message, v.created_at, v.uploaded_at,
         v.processing_status, v.processing_error_code, v.processing_error, v.processing_error_stage,
         v.processing_error_retryable, m.duration_seconds,
         (SELECT COALESCE(SUM(${stageWeightSql(flags)} * (CASE WHEN j.status = 'COMPLETED' THEN 100 ELSE j.progress END) / 100.0), 0)::int
            FROM processing_jobs j WHERE j.source_video_id = v.id AND j.run = v.processing_run) AS processing_progress
    FROM source_videos v
    JOIN projects p ON p.id = v.project_id
    LEFT JOIN video_metadata m ON m.source_video_id = v.id`;

const UPLOAD_SELECT = `
  SELECT u.id AS upload_id, u.workspace_id, v.id AS video_id, v.project_id, v.uploaded_by, v.file_name,
         v.size_bytes, v.content_type, v.storage_key, u.mode, u.storage_upload_id, u.part_size,
         u.part_count, u.status, u.expires_at, u.updated_at
    FROM video_uploads u
    JOIN source_videos v ON v.id = u.source_video_id`;

export interface VideoFilters {
  projectId?: string;
  status?: VideoStatus;
  q?: string;
  page: number;
  pageSize: number;
}

/** Every read/write takes workspaceId: ids from the client are never trusted on their own. */
export class VideosRepository {
  constructor(
    private readonly models: { SourceVideo: typeof SourceVideo; VideoUpload: typeof VideoUpload },
    private readonly sequelize: Sequelize,
    flags: StageFlags = { transcription: false, scenes: false, visualAnalysis: false, highlights: false },
  ) {
    this.VIDEO_SELECT = videoSelect(flags);
  }

  private readonly VIDEO_SELECT: string;

  async createWithUpload(
    input: {
      videoId: string;
      workspaceId: string;
      projectId: string;
      uploadedBy: string;
      fileName: string;
      contentType: string;
      sizeBytes: number;
      storageKey: string;
      mode: UploadMode;
      storageUploadId: string | null;
      partSize: number | null;
      partCount: number | null;
      expiresAt: Date;
    },
    transaction: Transaction,
  ): Promise<string> {
    await this.models.SourceVideo.create(
      {
        id: input.videoId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        uploadedBy: input.uploadedBy,
        fileName: input.fileName,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        storageKey: input.storageKey,
      },
      { transaction },
    );
    const upload = await this.models.VideoUpload.create(
      {
        sourceVideoId: input.videoId,
        workspaceId: input.workspaceId,
        mode: input.mode,
        storageUploadId: input.storageUploadId,
        partSize: input.partSize,
        partCount: input.partCount,
        expiresAt: input.expiresAt,
      },
      { transaction },
    );
    return upload.id;
  }

  // ---- videos --------------------------------------------------------------

  async listVideos(workspaceId: string, f: VideoFilters): Promise<Page<SourceVideoDto>> {
    const replacements = {
      workspaceId,
      projectId: f.projectId ?? null,
      status: f.status ?? null,
      like: f.q ? `%${escapeLike(f.q)}%` : null,
      limit: f.pageSize,
      offset: offsetOf(f.page, f.pageSize),
    };
    const where = `WHERE v.workspace_id = :workspaceId
        AND (:projectId::uuid IS NULL OR v.project_id = :projectId::uuid)
        AND (:status::text IS NULL OR v.status = :status::text)
        AND (:like::text IS NULL OR v.file_name ILIKE :like::text)`;

    const rows = await this.sequelize.query<VideoRow>(
      `${this.VIDEO_SELECT} ${where} ORDER BY v.created_at DESC, v.id LIMIT :limit OFFSET :offset`,
      { replacements, type: QueryTypes.SELECT },
    );
    const [counted] = await this.sequelize.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM source_videos v ${where}`,
      { replacements, type: QueryTypes.SELECT },
    );
    return { items: rows.map(toVideoDto), page: f.page, pageSize: f.pageSize, total: counted?.total ?? 0 };
  }

  async findVideoDto(workspaceId: string, videoId: string): Promise<SourceVideoDto | null> {
    const rows = await this.sequelize.query<VideoRow>(
      `${this.VIDEO_SELECT} WHERE v.workspace_id = :workspaceId AND v.id = :videoId`,
      { replacements: { workspaceId, videoId }, type: QueryTypes.SELECT },
    );
    return rows[0] ? toVideoDto(rows[0]) : null;
  }

  async findVideoRecord(workspaceId: string, videoId: string): Promise<VideoRecord | null> {
    const row = await this.models.SourceVideo.findOne({ where: { id: videoId, workspaceId } });
    if (!row) return null;
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      projectId: row.projectId,
      fileName: row.fileName,
      contentType: row.contentType,
      sizeBytes: Number(row.sizeBytes),
      storageKey: row.storageKey,
      status: row.status,
    };
  }

  async deleteVideo(workspaceId: string, videoId: string): Promise<void> {
    await this.models.SourceVideo.destroy({ where: { id: videoId, workspaceId } });
  }

  async markVideo(
    videoId: string,
    patch: { status: VideoStatus; errorMessage?: string | null; uploadedAt?: Date | null },
    transaction?: Transaction,
  ): Promise<void> {
    await this.models.SourceVideo.update(
      {
        status: patch.status,
        errorMessage: patch.errorMessage ?? null,
        ...(patch.uploadedAt !== undefined ? { uploadedAt: patch.uploadedAt } : {}),
      },
      { where: { id: videoId }, transaction },
    );
  }

  // ---- uploads -------------------------------------------------------------

  async findUpload(workspaceId: string, uploadId: string): Promise<UploadRecord | null> {
    const rows = await this.sequelize.query<UploadRow>(
      `${UPLOAD_SELECT} WHERE u.workspace_id = :workspaceId AND u.id = :uploadId`,
      { replacements: { workspaceId, uploadId }, type: QueryTypes.SELECT },
    );
    return rows[0] ? toUploadRecord(rows[0]) : null;
  }

  async findUploadByVideo(workspaceId: string, videoId: string): Promise<UploadRecord | null> {
    const rows = await this.sequelize.query<UploadRow>(
      `${UPLOAD_SELECT} WHERE u.workspace_id = :workspaceId AND v.id = :videoId`,
      { replacements: { workspaceId, videoId }, type: QueryTypes.SELECT },
    );
    return rows[0] ? toUploadRecord(rows[0]) : null;
  }

  async listActiveUploads(workspaceId: string, projectId?: string): Promise<UploadRecord[]> {
    const rows = await this.sequelize.query<UploadRow>(
      `${UPLOAD_SELECT}
        WHERE u.workspace_id = :workspaceId AND u.status IN ('INITIATED','FINALIZING')
          AND u.expires_at > now()
          AND (:projectId::uuid IS NULL OR v.project_id = :projectId::uuid)
        ORDER BY u.created_at DESC`,
      { replacements: { workspaceId, projectId: projectId ?? null }, type: QueryTypes.SELECT },
    );
    return rows.map(toUploadRecord);
  }

  async countActiveUploads(workspaceId: string): Promise<number> {
    const [row] = await this.sequelize.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM video_uploads
        WHERE workspace_id = :workspaceId AND status IN ('INITIATED','FINALIZING') AND expires_at > now()`,
      { replacements: { workspaceId }, type: QueryTypes.SELECT },
    );
    return row?.n ?? 0;
  }

  /**
   * Atomic compare-and-set on status. Returns false if the upload was not in one of the
   * `from` states (another request already moved it on), which serialises concurrent
   * completes/aborts without holding a transaction open across slow storage calls.
   * The answer comes from this statement's own RETURNING, never from a later re-read.
   */
  async transitionUpload(
    uploadId: string,
    from: UploadStatus[],
    to: UploadStatus,
    options: { completedAt?: Date } = {},
    transaction?: Transaction,
  ): Promise<boolean> {
    const rows = await this.sequelize.query<{ id: string }>(
      `UPDATE video_uploads
          SET status = :to, completed_at = COALESCE(:completedAt::timestamptz, completed_at), updated_at = now()
        WHERE id = :uploadId AND status IN (:from)
        RETURNING id`,
      {
        replacements: { uploadId, from, to, completedAt: options.completedAt ?? null },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    return rows.length > 0;
  }

  /** Active uploads past their deadline, oldest first (cleanup job). */
  async listExpiredActiveUploads(limit: number): Promise<UploadRecord[]> {
    const rows = await this.sequelize.query<UploadRow>(
      `${UPLOAD_SELECT}
        WHERE u.status = 'INITIATED' AND u.expires_at <= now()
        ORDER BY u.expires_at LIMIT :limit`,
      { replacements: { limit }, type: QueryTypes.SELECT },
    );
    return rows.map(toUploadRecord);
  }

  /** Uploads stuck in FINALIZING (a crash mid-completion). */
  async listStaleFinalizing(olderThanMinutes: number, limit: number): Promise<UploadRecord[]> {
    const rows = await this.sequelize.query<UploadRow>(
      `${UPLOAD_SELECT}
        WHERE u.status = 'FINALIZING' AND u.updated_at < now() - (:minutes || ' minutes')::interval
        ORDER BY u.updated_at LIMIT :limit`,
      { replacements: { minutes: String(olderThanMinutes), limit }, type: QueryTypes.SELECT },
    );
    return rows.map(toUploadRecord);
  }

  async listOpenMultipartForProject(workspaceId: string, projectId: string): Promise<UploadRecord[]> {
    const rows = await this.sequelize.query<UploadRow>(
      `${UPLOAD_SELECT}
        WHERE u.workspace_id = :workspaceId AND v.project_id = :projectId
          AND u.mode = 'MULTIPART' AND u.status IN ('INITIATED','FINALIZING')`,
      { replacements: { workspaceId, projectId }, type: QueryTypes.SELECT },
    );
    return rows.map(toUploadRecord);
  }
}
