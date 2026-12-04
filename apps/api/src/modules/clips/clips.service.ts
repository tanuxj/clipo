import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { z } from 'zod';
import {
  ASPECT_RATIOS,
  CAPTION_POSITIONS,
  CAPTION_PRESETS,
  CLIP_FIT_MODES,
  type AspectRatio,
  type CaptionCueDto,
  type CaptionSettingsDto,
  type ClipDto,
  type ClipFit,
  type ClipStatus,
  type Page,
} from '@clipo/shared-types';
import { AppError, ConflictError, NotFoundError, RateLimitedError, ServiceUnavailableError } from '../../common/errors';
import { enqueueOutboxEvent } from '../../common/events/outbox-enqueue';
import { getLogger } from '../../common/logger/logger';
import { paginationQuery, offsetOf } from '../../common/utils/pagination';
import { clipKey, clipsPrefix } from '../../integrations/storage/storage.keys';
import { StorageError, type StorageProvider } from '../../integrations/storage/storage.types';
import { retryDelayMs } from '../processing/processing.plan';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import {
  applyCueEdits,
  buildAss,
  buildCues,
  captionSettingsSchema,
  cleanCueText,
  cueEditSchema,
  DEFAULT_CAPTIONS,
  InvalidCuesError,
  resolveReframe,
  toSrt,
  toVtt,
  type FaceBox,
  type SourceWord,
} from './clips.logic';

export interface ClipsConfig {
  renderingEnabled: boolean;
  minSeconds: number;
  maxSeconds: number;
  maxAttempts: number;
  stallSeconds: number;
  maxConcurrentPerWorkspace: number;
  workerUrlTtlSeconds: number;
  signedUrlTtlSeconds: number;
}

// ---- request shapes ----------------------------------------------------------------------------------------------

const finite = z.number().refine(Number.isFinite, 'must be a finite number');
const titleField = z.string().trim().min(1).max(100);

export const createClipBody = z
  .object({
    videoId: z.uuid(),
    highlightId: z.uuid().optional(),
    startSeconds: finite.min(0).optional(),
    endSeconds: finite.min(0).optional(),
    title: titleField.optional(),
    aspect: z.enum(Object.keys(ASPECT_RATIOS) as [AspectRatio, ...AspectRatio[]]).default('9:16'),
    fit: z.enum(CLIP_FIT_MODES).default('fill'),
    centerX: finite.min(0).max(1).nullable().default(null),
    captions: captionSettingsSchema.default(DEFAULT_CAPTIONS),
    render: z.boolean().default(true),
  })
  .refine((b) => b.highlightId || (b.startSeconds !== undefined && b.endSeconds !== undefined), {
    message: 'Give a highlightId, or both startSeconds and endSeconds.',
  });
export type CreateClipBody = z.infer<typeof createClipBody>;

export const updateClipBody = z
  .object({
    title: titleField,
    aspect: z.enum(Object.keys(ASPECT_RATIOS) as [AspectRatio, ...AspectRatio[]]),
    fit: z.enum(CLIP_FIT_MODES),
    centerX: finite.min(0).max(1).nullable(),
    captions: z.object({
      enabled: z.boolean(),
      preset: z.enum(CAPTION_PRESETS),
      position: z.enum(CAPTION_POSITIONS),
    }),
    cues: z.array(cueEditSchema).max(400),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change.' });
export type UpdateClipBody = z.infer<typeof updateClipBody>;

export const clipParams = z.object({ workspaceId: z.uuid(), clipId: z.uuid() });
export const listClipsQuery = z.object({
  ...paginationQuery,
  videoId: z.uuid().optional(),
  projectId: z.uuid().optional(),
});
export type ListClipsQuery = z.infer<typeof listClipsQuery>;
export const clipDownloadQuery = z.object({ inline: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') });
export const captionExportQuery = z.object({ format: z.enum(['srt', 'vtt']).default('srt') });

// ---- rows ------------------------------------------------------------------------------------------------------

interface ClipRow {
  id: string;
  workspace_id: string;
  project_id: string;
  source_video_id: string;
  highlight_id: string | null;
  title: string;
  start_seconds: string;
  end_seconds: string;
  aspect: AspectRatio;
  fit: ClipFit;
  center_x: string | null;
  captions: CaptionSettingsDto;
  cues: CaptionCueDto[];
  status: ClipStatus;
  render_run: number;
  attempt: number;
  max_attempts: number;
  progress: number;
  worker_id: string | null;
  render_spec: { mode: ClipFit; centerX: number } | null;
  warnings: string[];
  error_code: string | null;
  error_message: string | null;
  output_key: string | null;
  output_size_bytes: string | null;
  output_width: number | null;
  output_height: number | null;
  output_duration: string | null;
  created_at: Date;
  updated_at: Date;
}

const ACTIVE: ClipStatus[] = ['QUEUED', 'PROCESSING', 'RETRYING'];

function toDto(r: ClipRow): ClipDto {
  const start = Number(r.start_seconds);
  const end = Number(r.end_seconds);
  return {
    id: r.id,
    videoId: r.source_video_id,
    highlightId: r.highlight_id,
    title: r.title,
    startSeconds: start,
    endSeconds: end,
    durationSeconds: Math.round((end - start) * 1000) / 1000,
    aspect: r.aspect,
    fit: r.fit,
    centerX: r.center_x === null ? null : Number(r.center_x),
    captions: r.captions,
    cues: r.cues,
    status: r.status,
    progress: r.progress,
    warnings: r.warnings,
    error: r.error_code ? { code: r.error_code, message: r.error_message ?? 'The render failed.' } : null,
    output: r.output_key
      ? {
          sizeBytes: Number(r.output_size_bytes),
          width: r.output_width!,
          height: r.output_height!,
          durationSeconds: Number(r.output_duration),
        }
      : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** What a worker is told when it asks to start a render. */
export type RenderStartResult =
  | { action: 'skip'; reason: string }
  | { action: 'run'; jobId: string; stage: 'rendering'; run: number; attempt: number; maxAttempts: number; input: Record<string, unknown> };

export interface RenderClaim {
  workerId: string;
  attempt: number;
}

const resultSchema = z.object({
  sizeBytes: z.number().int().min(1),
  width: z.number().int().min(16).max(8192),
  height: z.number().int().min(16).max(8192),
  durationSeconds: finite.min(0.1),
});

export class ClipsService {
  private readonly logger = getLogger().child({ component: 'clips' });
  private timer: NodeJS.Timeout | undefined;
  private reconciling = false;

  constructor(
    private readonly deps: {
      sequelize: Sequelize;
      storage: StorageProvider;
      config: ClipsConfig;
    },
  ) {}

  private get sql() {
    return this.deps.sequelize;
  }

  // ---- people-facing ---------------------------------------------------------------------------------------------

  async create(ctx: WorkspaceContext, body: CreateClipBody): Promise<ClipDto> {
    const { config } = this.deps;
    if (body.render && !config.renderingEnabled) throw renderingDisabled();
    const [video] = await this.sql.query<{ id: string; project_id: string; file_name: string; processing_status: string; duration: string | null }>(
      `SELECT v.id, v.project_id, v.file_name, v.processing_status, m.duration_seconds AS duration
         FROM source_videos v LEFT JOIN video_metadata m ON m.source_video_id = v.id
        WHERE v.id = :videoId AND v.workspace_id = :workspaceId AND v.status = 'UPLOADED'`,
      { replacements: { videoId: body.videoId, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT },
    );
    if (!video) throw new NotFoundError('Video not found');
    if (video.processing_status !== 'READY' || video.duration === null) {
      throw new AppError(409, 'VIDEO_NOT_READY', 'This video has not finished processing yet.');
    }

    let start = body.startSeconds ?? 0;
    let end = body.endSeconds ?? 0;
    let title = body.title;
    let highlightId: string | null = null;
    if (body.highlightId) {
      const [h] = await this.sql.query<{ id: string; start_seconds: string; end_seconds: string; title: string }>(
        `SELECT id, start_seconds, end_seconds, title FROM highlight_candidates
          WHERE id = :id AND source_video_id = :videoId AND workspace_id = :workspaceId`,
        { replacements: { id: body.highlightId, videoId: body.videoId, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT },
      );
      if (!h) throw new NotFoundError('Highlight not found');
      highlightId = h.id;
      start = Number(h.start_seconds);
      end = Number(h.end_seconds);
      title = title ?? h.title;
    }
    this.assertRange(start, end, Number(video.duration));
    title = cleanCueText(title ?? 'Clip').slice(0, 100) || 'Clip';

    const cues = await this.cuesFor(body.videoId, start, end);
    const id = await this.sql.transaction(async (tx) => {
      const [row] = await this.sql.query<{ id: string }>(
        `INSERT INTO clips (workspace_id, project_id, source_video_id, highlight_id, created_by, title, start_seconds, end_seconds,
                            aspect, fit, center_x, captions, cues, max_attempts)
         VALUES (:workspaceId, :projectId, :videoId, :highlightId, :userId, :title, :start, :end,
                 :aspect, :fit, :centerX, :captions::jsonb, :cues::jsonb, :maxAttempts)
         RETURNING id`,
        {
          replacements: {
            workspaceId: ctx.workspaceId,
            projectId: video.project_id,
            videoId: body.videoId,
            highlightId,
            userId: ctx.userId,
            title,
            start,
            end,
            aspect: body.aspect,
            fit: body.fit,
            centerX: body.centerX,
            captions: JSON.stringify(body.captions),
            cues: JSON.stringify(cues),
            maxAttempts: config.maxAttempts,
          },
          type: QueryTypes.SELECT,
          transaction: tx,
        },
      );
      if (body.render) await this.queueRender(row!.id, ctx.workspaceId, tx);
      return row!.id;
    });
    return this.get(ctx, id);
  }

  async list(ctx: WorkspaceContext, q: ListClipsQuery): Promise<Page<ClipDto>> {
    const replacements = {
      workspaceId: ctx.workspaceId,
      videoId: q.videoId ?? null,
      projectId: q.projectId ?? null,
      limit: q.pageSize,
      offset: offsetOf(q.page, q.pageSize),
    };
    const where = `WHERE workspace_id = :workspaceId AND (:videoId::uuid IS NULL OR source_video_id = :videoId::uuid)
                     AND (:projectId::uuid IS NULL OR project_id = :projectId::uuid)`;
    const rows = await this.sql.query<ClipRow>(`SELECT * FROM clips ${where} ORDER BY created_at DESC, id LIMIT :limit OFFSET :offset`, {
      replacements,
      type: QueryTypes.SELECT,
    });
    const [counted] = await this.sql.query<{ total: number }>(`SELECT count(*)::int AS total FROM clips ${where}`, { replacements, type: QueryTypes.SELECT });
    return { items: rows.map(toDto), page: q.page, pageSize: q.pageSize, total: counted?.total ?? 0 };
  }

  async get(ctx: WorkspaceContext, clipId: string): Promise<ClipDto> {
    return toDto(await this.require(ctx.workspaceId, clipId));
  }

  /**
   * Changes how the NEXT render will look. The range is fixed (changing it is the editor's job); the current output, if
   * any, is untouched until a new render is verified. Captions are edited as text and never call the speech provider.
   */
  async update(ctx: WorkspaceContext, clipId: string, body: UpdateClipBody): Promise<ClipDto> {
    const clip = await this.require(ctx.workspaceId, clipId);
    const duration = Number(clip.end_seconds) - Number(clip.start_seconds);
    let cues = clip.cues;
    if (body.cues) {
      try {
        cues = applyCueEdits(body.cues, clip.cues, duration);
      } catch (err) {
        if (err instanceof InvalidCuesError) throw new AppError(422, 'INVALID_CAPTIONS', err.message);
        throw err;
      }
    }
    const title = body.title !== undefined ? cleanCueText(body.title).slice(0, 100) || clip.title : clip.title;
    await this.sql.query(
      `UPDATE clips SET title = :title, aspect = :aspect, fit = :fit, center_x = :centerX, captions = :captions::jsonb,
              cues = :cues::jsonb, updated_at = now()
        WHERE id = :id AND workspace_id = :workspaceId`,
      {
        replacements: {
          id: clipId,
          workspaceId: ctx.workspaceId,
          title,
          aspect: body.aspect ?? clip.aspect,
          fit: body.fit ?? clip.fit,
          centerX: body.centerX !== undefined ? body.centerX : clip.center_x,
          captions: JSON.stringify(body.captions ?? clip.captions),
          cues: JSON.stringify(cues),
        },
      },
    );
    return this.get(ctx, clipId);
  }

  async render(ctx: WorkspaceContext, clipId: string): Promise<ClipDto> {
    if (!this.deps.config.renderingEnabled) throw renderingDisabled();
    await this.require(ctx.workspaceId, clipId);
    await this.sql.transaction((tx) => this.queueRender(clipId, ctx.workspaceId, tx));
    return this.get(ctx, clipId);
  }

  /** Stops a queued or running render. A clip that already has a verified output goes back to COMPLETED with that output. */
  async cancel(ctx: WorkspaceContext, clipId: string): Promise<ClipDto> {
    const clip = await this.require(ctx.workspaceId, clipId);
    if (!ACTIVE.includes(clip.status)) throw new ConflictError('This clip is not being rendered.');
    await this.sql.query(
      `UPDATE clips SET status = CASE WHEN output_key IS NULL THEN 'CANCELLED' ELSE 'COMPLETED' END,
              worker_id = NULL, progress = CASE WHEN output_key IS NULL THEN 0 ELSE 100 END,
              error_code = NULL, error_message = NULL, finished_at = now(), updated_at = now()
        WHERE id = :id AND workspace_id = :workspaceId AND status IN ('QUEUED','PROCESSING','RETRYING')`,
      { replacements: { id: clipId, workspaceId: ctx.workspaceId } },
    );
    await this.removeObjects(clip, `${clipDir(clip)}render-${clip.render_run}.mp4`);
    return this.get(ctx, clipId);
  }

  /** Removes the stored files first, then the row, so the database never says a clip is gone while its bytes remain. */
  async delete(ctx: WorkspaceContext, clipId: string): Promise<void> {
    const clip = await this.require(ctx.workspaceId, clipId);
    try {
      const keys = await this.deps.storage.listObjects(clipDir(clip));
      if (keys.length) await this.deps.storage.deleteObjects(keys);
    } catch (err) {
      throw err instanceof StorageError ? new ServiceUnavailableError('Storage is temporarily unavailable.', err) : err;
    }
    await this.sql.query(`DELETE FROM clips WHERE id = :id AND workspace_id = :workspaceId`, { replacements: { id: clipId, workspaceId: ctx.workspaceId } });
  }

  async downloadUrl(ctx: WorkspaceContext, clipId: string, inline: boolean): Promise<{ url: string; expiresInSeconds: number }> {
    const clip = await this.require(ctx.workspaceId, clipId);
    if (!clip.output_key) throw new AppError(409, 'CLIP_NOT_READY', 'This clip has not been rendered yet.');
    const ttl = this.deps.config.signedUrlTtlSeconds;
    try {
      const safe = clip.title.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'clip';
      const url = await this.deps.storage.getDownloadUrl(clip.output_key, { fileName: `${safe}-${clip.aspect.replace(':', 'x')}.mp4`, inline, expiresInSeconds: ttl });
      return { url, expiresInSeconds: ttl };
    } catch (err) {
      throw err instanceof StorageError ? new ServiceUnavailableError('Storage is temporarily unavailable.', err) : err;
    }
  }

  async captionExport(ctx: WorkspaceContext, clipId: string, format: 'srt' | 'vtt'): Promise<{ body: string; fileName: string; contentType: string }> {
    const clip = await this.require(ctx.workspaceId, clipId);
    if (clip.cues.length === 0) throw new AppError(404, 'NO_CAPTIONS', 'This clip has no captions to export.');
    const safe = clip.title.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'clip';
    return format === 'srt'
      ? { body: toSrt(clip.cues), fileName: `${safe}.srt`, contentType: 'application/x-subrip; charset=utf-8' }
      : { body: toVtt(clip.cues), fileName: `${safe}.vtt`, contentType: 'text/vtt; charset=utf-8' };
  }

  // ---- worker protocol -------------------------------------------------------------------------------------------

  async start(clipId: string, workerId: string): Promise<RenderStartResult> {
    const clip = await this.find(clipId);
    if (!clip) throw new NotFoundError('Render not found');
    if (!ACTIVE.includes(clip.status)) return { action: 'skip', reason: clip.status.toLowerCase() };

    const [claimed] = await this.sql.query<ClipRow>(
      `UPDATE clips SET status = 'PROCESSING', attempt = attempt + 1, worker_id = :workerId, progress = 0,
              started_at = COALESCE(started_at, now()), heartbeat_at = now(), error_code = NULL, error_message = NULL, updated_at = now()
        WHERE id = :clipId AND status IN ('QUEUED','RETRYING') RETURNING *`,
      { replacements: { clipId, workerId }, type: QueryTypes.SELECT },
    );
    if (!claimed) return { action: 'skip', reason: 'in_progress' };

    try {
      const input = await this.buildInput(claimed);
      return { action: 'run', jobId: clipId, stage: 'rendering', run: claimed.render_run, attempt: claimed.attempt, maxAttempts: claimed.max_attempts, input };
    } catch (err) {
      this.logger.error({ clipId, err }, 'could not prepare render input');
      await this.applyFailure(claimed, { code: 'PREPARE_FAILED', message: 'Could not prepare the render; storage may be unavailable.', retryable: true });
      return { action: 'skip', reason: 'retry_scheduled' };
    }
  }

  private async buildInput(clip: ClipRow): Promise<Record<string, unknown>> {
    const { storage, config } = this.deps;
    const [video] = await this.sql.query<{ storage_key: string }>(`SELECT storage_key FROM source_videos WHERE id = :id`, {
      replacements: { id: clip.source_video_id },
      type: QueryTypes.SELECT,
    });
    if (!video) throw new Error('source video is gone');
    const { width, height } = ASPECT_RATIOS[clip.aspect];
    const spec = clip.render_spec ?? { mode: clip.fit, centerX: 0.5 };
    const duration = Number(clip.end_seconds) - Number(clip.start_seconds);
    const key = clipKey(clip.workspace_id, clip.project_id, clip.source_video_id, clip.id, clip.render_run);
    return {
      inputUrl: await storage.getWorkerUrl('GET', video.storage_key, { expiresInSeconds: config.workerUrlTtlSeconds }),
      uploadUrl: await storage.getWorkerUrl('PUT', key, { expiresInSeconds: config.workerUrlTtlSeconds, contentType: 'video/mp4' }),
      uploadContentType: 'video/mp4',
      startSeconds: Number(clip.start_seconds),
      durationSeconds: Math.round(duration * 1000) / 1000,
      width,
      height,
      mode: spec.mode,
      centerX: spec.centerX,
      subtitles: buildAss(clip.cues, clip.captions, width, height),
    };
  }

  async progress(clipId: string, claim: RenderClaim, progress: number): Promise<{ continue: boolean; reason?: string }> {
    const rows = await this.sql.query<{ id: string }>(
      `UPDATE clips SET progress = GREATEST(progress, :progress), heartbeat_at = now(), updated_at = now()
        WHERE id = :clipId AND status = 'PROCESSING' AND worker_id = :workerId AND attempt = :attempt RETURNING id`,
      { replacements: { clipId, workerId: claim.workerId, attempt: claim.attempt, progress: Math.max(0, Math.min(99, Math.round(progress))) }, type: QueryTypes.SELECT },
    );
    if (rows.length) return { continue: true };
    const clip = await this.find(clipId);
    return { continue: false, reason: clip ? clip.status.toLowerCase() : 'gone' };
  }

  /**
   * The worker says the file is uploaded. Nothing is believed until it is checked: the object must exist in storage with
   * the size the worker reported, and the picture size and length must match what was asked for. Only then does the
   * clip become COMPLETED and point at the new file; the previous output (if any) is removed after that.
   */
  async complete(clipId: string, claim: RenderClaim, raw: unknown): Promise<{ status: 'completed' | 'failed' }> {
    const clip = await this.requireClaimed(clipId, claim);
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success) return this.failVerify(clip, claim, 'The render result was not in the expected shape.');
    const r = parsed.data;

    const expected = ASPECT_RATIOS[clip.aspect];
    const expectedDuration = Number(clip.end_seconds) - Number(clip.start_seconds);
    if (r.width !== expected.width || r.height !== expected.height) {
      return this.failVerify(clip, claim, `The rendered picture is ${r.width}x${r.height}, expected ${expected.width}x${expected.height}.`);
    }
    if (Math.abs(r.durationSeconds - expectedDuration) > Math.max(0.5, expectedDuration * 0.03)) {
      return this.failVerify(clip, claim, `The rendered clip is ${r.durationSeconds.toFixed(1)}s long, expected ${expectedDuration.toFixed(1)}s.`);
    }

    const key = clipKey(clip.workspace_id, clip.project_id, clip.source_video_id, clip.id, clip.render_run);
    let meta;
    try {
      meta = await this.deps.storage.getObjectMetadata(key);
    } catch (err) {
      this.logger.error({ clipId, err }, 'could not verify the rendered object');
      await this.applyFailure(clip, { code: 'VERIFY_UNAVAILABLE', message: 'Could not check the rendered file in storage. Retrying.', retryable: true });
      return { status: 'failed' };
    }
    if (!meta) return this.failVerify(clip, claim, 'The rendered file is not in storage.');
    if (meta.size !== r.sizeBytes) return this.failVerify(clip, claim, 'The stored file is not the size the worker reported.');

    const previousKey = clip.output_key;
    const rows = await this.sql.query<{ id: string }>(
      `UPDATE clips SET status = 'COMPLETED', progress = 100, worker_id = NULL, output_key = :key, output_size_bytes = :size,
              output_width = :width, output_height = :height, output_duration = :duration, error_code = NULL, error_message = NULL,
              finished_at = now(), updated_at = now()
        WHERE id = :clipId AND status = 'PROCESSING' AND worker_id = :workerId AND attempt = :attempt RETURNING id`,
      { replacements: { clipId, key, size: r.sizeBytes, width: r.width, height: r.height, duration: r.durationSeconds, workerId: claim.workerId, attempt: claim.attempt }, type: QueryTypes.SELECT },
    );
    if (!rows.length) throw new AppError(409, 'JOB_NOT_ACTIVE', 'This render is no longer active for this worker.');
    if (previousKey && previousKey !== key) await this.removeObjects(clip, previousKey);
    return { status: 'completed' };
  }

  private async failVerify(clip: ClipRow, claim: RenderClaim, message: string): Promise<{ status: 'failed' }> {
    await this.applyFailure({ ...clip, attempt: claim.attempt }, { code: 'RENDER_INVALID', message: `${message} Retrying.`, retryable: true });
    return { status: 'failed' };
  }

  async fail(clipId: string, claim: RenderClaim, failure: { code: string; message: string; retryable: boolean }): Promise<{ retry: boolean; delayMs?: number }> {
    const clip = await this.requireClaimed(clipId, claim);
    return this.applyFailure(clip, failure);
  }

  private async applyFailure(clip: ClipRow, failure: { code: string; message: string; retryable: boolean }): Promise<{ retry: boolean; delayMs?: number }> {
    const message = failure.message.slice(0, 1000);
    if (failure.retryable && clip.attempt < clip.max_attempts) {
      const delayMs = retryDelayMs(clip.attempt);
      const moved = await this.sql.transaction(async (tx) => {
        const rows = await this.sql.query<{ id: string }>(
          `UPDATE clips SET status = 'RETRYING', error_code = :code, error_message = :message, worker_id = NULL, updated_at = now()
            WHERE id = :id AND status = 'PROCESSING' AND attempt = :attempt RETURNING id`,
          { replacements: { id: clip.id, code: failure.code, message, attempt: clip.attempt }, type: QueryTypes.SELECT, transaction: tx },
        );
        if (!rows.length) return false;
        await this.publish(clip.id, clip.workspace_id, clip.source_video_id, tx, delayMs);
        return true;
      });
      return moved ? { retry: true, delayMs } : { retry: false };
    }
    await this.sql.query(
      `UPDATE clips SET status = 'FAILED', error_code = :code, error_message = :message, worker_id = NULL, finished_at = now(), updated_at = now()
        WHERE id = :id AND status IN ('PROCESSING','RETRYING')`,
      { replacements: { id: clip.id, code: failure.code, message } },
    );
    // Whatever this run uploaded is unwanted; the previous verified output (a different key) stays.
    await this.removeObjects(clip, `${clipDir(clip)}render-${clip.render_run}.mp4`);
    return { retry: false };
  }

  // ---- reconciler ------------------------------------------------------------------------------------------------

  /** Same repairs as the pipeline's: stalled workers are retried, and waiting renders whose message may be lost are re-published. */
  async reconcileOnce(): Promise<{ stalled: number; republished: number }> {
    const stalledRows = await this.sql.query<ClipRow>(
      `SELECT * FROM clips WHERE status = 'PROCESSING' AND heartbeat_at < now() - (:stall || ' seconds')::interval ORDER BY heartbeat_at LIMIT 50`,
      { replacements: { stall: String(this.deps.config.stallSeconds) }, type: QueryTypes.SELECT },
    );
    for (const clip of stalledRows) await this.applyFailure(clip, { code: 'WORKER_STALLED', message: 'The worker stopped responding.', retryable: true });

    let republished = 0;
    const waiting = await this.sql.query<ClipRow>(
      `SELECT * FROM clips WHERE status IN ('QUEUED','RETRYING') AND updated_at < now() - interval '30 minutes' ORDER BY updated_at LIMIT 50`,
      { type: QueryTypes.SELECT },
    );
    for (const clip of waiting) {
      await this.sql.transaction(async (tx) => {
        const rows = await this.sql.query<{ id: string }>(`UPDATE clips SET updated_at = now() WHERE id = :id AND status IN ('QUEUED','RETRYING') RETURNING id`, {
          replacements: { id: clip.id },
          type: QueryTypes.SELECT,
          transaction: tx,
        });
        if (rows.length) {
          await this.publish(clip.id, clip.workspace_id, clip.source_video_id, tx, 0);
          republished++;
        }
      });
    }
    if (stalledRows.length || republished) this.logger.warn({ stalled: stalledRows.length, republished }, 'renders reconciled');
    return { stalled: stalledRows.length, republished };
  }

  startReconciler(intervalMs: number): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.reconciling) return;
      this.reconciling = true;
      try {
        await this.reconcileOnce();
      } catch (err) {
        this.logger.error({ err }, 'render reconcile failed');
      } finally {
        this.reconciling = false;
      }
    };
    this.timer = setInterval(() => void tick(), intervalMs);
    this.timer.unref();
  }

  async stopReconciler(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.reconciling) await new Promise((r) => setTimeout(r, 25));
  }

  // ---- internals -------------------------------------------------------------------------------------------------

  private assertRange(start: number, end: number, videoDuration: number): void {
    const { minSeconds, maxSeconds } = this.deps.config;
    if (!(end > start)) throw new AppError(422, 'INVALID_RANGE', 'The clip must end after it starts.');
    if (end > videoDuration + 0.5) throw new AppError(422, 'INVALID_RANGE', 'The clip runs past the end of the video.');
    const length = end - start;
    if (length < minSeconds) throw new AppError(422, 'INVALID_RANGE', `A clip must be at least ${minSeconds} seconds long.`);
    if (length > maxSeconds) throw new AppError(422, 'INVALID_RANGE', `A clip can be at most ${maxSeconds} seconds long.`);
  }

  private async cuesFor(videoId: string, start: number, end: number): Promise<CaptionCueDto[]> {
    const rows = await this.sql.query<{ words: SourceWord[] }>(
      `SELECT s.words FROM transcript_segments s JOIN transcripts t ON t.id = s.transcript_id
        WHERE t.source_video_id = :videoId AND s.end_seconds > :start AND s.start_seconds < :end ORDER BY s.idx`,
      { replacements: { videoId, start, end }, type: QueryTypes.SELECT },
    );
    return buildCues(rows.flatMap((r) => r.words), start, end);
  }

  /** Marks the clip QUEUED for a new run and publishes it, in the caller's transaction. Resolves the framing now. */
  private async queueRender(clipId: string, workspaceId: string, tx: Transaction): Promise<void> {
    const { config } = this.deps;
    const [clip] = await this.sql.query<ClipRow>(`SELECT * FROM clips WHERE id = :clipId AND workspace_id = :workspaceId FOR UPDATE`, {
      replacements: { clipId, workspaceId },
      type: QueryTypes.SELECT,
      transaction: tx,
    });
    if (!clip) throw new NotFoundError('Clip not found');
    if (ACTIVE.includes(clip.status)) throw new ConflictError('This clip is already being rendered.');
    const [active] = await this.sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM clips WHERE workspace_id = :workspaceId AND status IN ('QUEUED','PROCESSING','RETRYING')`,
      { replacements: { workspaceId }, type: QueryTypes.SELECT, transaction: tx },
    );
    if ((active?.n ?? 0) >= config.maxConcurrentPerWorkspace) {
      throw new RateLimitedError(`You can have ${config.maxConcurrentPerWorkspace} renders in progress at once. Wait for one to finish.`);
    }

    const reframe = await this.reframeFor(clip, tx);
    const warnings = [...reframe.warnings];
    if (clip.captions.enabled && clip.cues.length === 0) warnings.push('no_captions_available');
    await this.sql.query(
      `UPDATE clips SET status = 'QUEUED', render_run = render_run + 1, attempt = 0, progress = 0, worker_id = NULL,
              render_spec = :spec::jsonb, warnings = :warnings::jsonb, error_code = NULL, error_message = NULL,
              queued_at = now(), started_at = NULL, heartbeat_at = NULL, finished_at = NULL, max_attempts = :maxAttempts, updated_at = now()
        WHERE id = :clipId`,
      { replacements: { clipId, spec: JSON.stringify({ mode: reframe.mode, centerX: reframe.centerX }), warnings: JSON.stringify(warnings), maxAttempts: config.maxAttempts }, transaction: tx },
    );
    await this.publish(clipId, workspaceId, clip.source_video_id, tx, 0);
  }

  private async reframeFor(clip: ClipRow, tx: Transaction) {
    const [meta] = await this.sql.query<{ width: number | null; height: number | null; rotation: number }>(
      `SELECT width, height, rotation FROM video_metadata WHERE source_video_id = :id`,
      { replacements: { id: clip.source_video_id }, type: QueryTypes.SELECT, transaction: tx },
    );
    const swap = meta ? Math.abs(meta.rotation) % 180 === 90 : false;
    const w = meta?.width ?? 1920;
    const h = meta?.height ?? 1080;
    const frames = await this.sql.query<{ faces: FaceBox[] }>(
      `SELECT faces FROM video_frames WHERE source_video_id = :id AND timestamp_seconds >= :start AND timestamp_seconds <= :end`,
      { replacements: { id: clip.source_video_id, start: Number(clip.start_seconds), end: Number(clip.end_seconds) }, type: QueryTypes.SELECT, transaction: tx },
    );
    return resolveReframe({
      aspect: clip.aspect,
      sourceWidth: swap ? h : w,
      sourceHeight: swap ? w : h,
      fit: clip.fit,
      manualCenterX: clip.center_x === null ? null : Number(clip.center_x),
      facesByFrame: frames.map((f) => f.faces),
    });
  }

  private async publish(clipId: string, workspaceId: string, videoId: string, tx: Transaction, delayMs: number): Promise<void> {
    const event = await enqueueOutboxEvent(
      { aggregateType: 'clip', aggregateId: clipId, topic: 'rendering', payload: { jobId: clipId, stage: 'rendering', workspaceId, videoId } },
      tx,
    );
    if (delayMs > 0) await event.update({ availableAt: new Date(Date.now() + delayMs) }, { transaction: tx });
  }

  private async removeObjects(clip: ClipRow, ...keys: string[]): Promise<void> {
    try {
      await this.deps.storage.deleteObjects(keys);
    } catch (err) {
      // Leftovers are removed with the clip or video; a storage hiccup must not undo a successful state change.
      this.logger.warn({ clipId: clip.id, err }, 'could not remove render objects');
    }
  }

  private async requireClaimed(clipId: string, claim: RenderClaim): Promise<ClipRow> {
    const clip = await this.find(clipId);
    if (!clip) throw new NotFoundError('Render not found');
    if (clip.status !== 'PROCESSING' || clip.worker_id !== claim.workerId || clip.attempt !== claim.attempt) {
      throw new AppError(409, 'JOB_NOT_ACTIVE', 'This render is not active for this worker (cancelled, retried or taken over).');
    }
    return clip;
  }

  private async find(clipId: string): Promise<ClipRow | null> {
    const [row] = await this.sql.query<ClipRow>(`SELECT * FROM clips WHERE id = :clipId`, { replacements: { clipId }, type: QueryTypes.SELECT });
    return row ?? null;
  }

  private async require(workspaceId: string, clipId: string): Promise<ClipRow> {
    const [row] = await this.sql.query<ClipRow>(`SELECT * FROM clips WHERE id = :clipId AND workspace_id = :workspaceId`, {
      replacements: { clipId, workspaceId },
      type: QueryTypes.SELECT,
    });
    if (!row) throw new NotFoundError('Clip not found');
    return row;
  }
}

function clipDir(clip: Pick<ClipRow, 'workspace_id' | 'project_id' | 'source_video_id' | 'id'>): string {
  return `${clipsPrefix(clip.workspace_id, clip.project_id, clip.source_video_id)}${clip.id}/`;
}

function renderingDisabled(): AppError {
  return new AppError(503, 'RENDERING_DISABLED', 'Clip rendering is not enabled on this server.');
}
