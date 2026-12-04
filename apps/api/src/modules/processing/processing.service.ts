import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { z } from 'zod';
import {
  type AudioArtifactDto,
  type PipelineStage,
  type ProcessingErrorDto,
  type ProcessingEventDto,
  type ProcessingStatus,
  type ProcessingStageDto,
  type VideoMetadataDto,
  type VideoProcessingDto,
} from '@clipo/shared-types';
import { AppError, ConflictError, NotFoundError } from '../../common/errors';
import { enqueueOutboxEvent } from '../../common/events/outbox-enqueue';
import { getLogger } from '../../common/logger/logger';
import { InvalidWordsError } from '../transcripts/transcript.logic';
import { chunkBodySchema, type TranscriptsService } from '../transcripts/transcripts.service';
import { analysisBodySchema, frameUrlsBodySchema, InvalidAnalysisError, type ScenesService } from '../scenes/scenes.service';
import { InvalidWindowError, windowBodySchema, type HighlightsService } from '../highlights/highlights.service';
import { InvalidScenesError, scenesResultSchema, validateScenes } from '../scenes/scenes.logic';
import { audioChunkKey, audioPrefix, clipsPrefix, framesPrefix } from '../../integrations/storage/storage.keys';
import { StorageError, type StorageProvider } from '../../integrations/storage/storage.types';
import type { EntitlementsService } from '../billing/entitlements.service';
import { USAGE_METRICS, type UsageService } from '../billing/usage.service';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import { activeStages, nextStage, overallProgress, planAudioChunks, retryDelayMs, type AudioChunkPlan, type StageFlags } from './processing.plan';

export interface ProcessingConfig {
  maxAttempts: number;
  stallSeconds: number;
  maxVideoDurationSeconds: number;
  audioChunkSeconds: number;
  /** Extra audio on each side of an internal chunk boundary (only used when transcription is on). */
  audioOverlapSeconds: number;
  /** When off, a video is READY after audio extraction and no transcription job is ever queued. */
  transcriptionEnabled: boolean;
  /** Adds the scene stage (keyframes, faces, quality) after transcription/audio. */
  scenesEnabled: boolean;
  /** Adds a vision-model stage over a few selected frames; requires scenes. */
  visualAnalysisEnabled: boolean;
  /** Adds the highlight stage after the others; requires transcription. */
  highlightsEnabled: boolean;
  /** Upper bound on frames the scene stage may store. */
  maxFrames: number;
  /** Lifetime of the signed URLs handed to workers. */
  workerUrlTtlSeconds: number;
}

interface JobRow {
  id: string;
  workspace_id: string;
  source_video_id: string;
  stage: PipelineStage;
  run: number;
  status: string;
  attempt: number;
  max_attempts: number;
  progress: number;
  worker_id: string | null;
  input: { chunks?: AudioChunkPlan[] } | null;
  error_code: string | null;
  error_message: string | null;
  started_at: Date | null;
  finished_at: Date | null;
}

interface VideoRow {
  id: string;
  workspace_id: string;
  project_id: string;
  storage_key: string;
  status: string;
  size_bytes: string;
  processing_status: ProcessingStatus;
  processing_run: number;
  usage_reservation_id: string | null;
}

/** What a worker is told when it asks to start a job. */
export type StartResult =
  | { action: 'skip'; reason: string }
  | {
      action: 'run';
      jobId: string;
      stage: PipelineStage;
      run: number;
      attempt: number;
      maxAttempts: number;
      input: Record<string, unknown>;
    };

/** Worker-facing fence: the caller must be the worker that currently holds this attempt. */
export interface Claim {
  workerId: string;
  attempt: number;
}

const probeSchema = z.object({
  durationSeconds: z.number().finite(),
  container: z.string().min(1).max(128),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  frameRate: z.number().finite().positive().nullable(),
  bitrate: z.number().int().nonnegative().nullable(),
  rotation: z.number().int().min(-360).max(360).default(0),
  videoCodec: z.string().max(64).nullable(),
  audioCodec: z.string().max(64).nullable(),
  audioChannels: z.number().int().positive().nullable(),
  audioSampleRate: z.number().int().positive().nullable(),
  hasAudio: z.boolean(),
  sizeBytes: z.number().int().nonnegative(),
  streams: z.array(z.record(z.string(), z.unknown())).max(32).default([]),
});

const audioResultSchema = z.object({
  format: z.literal('flac'),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().positive(),
  chunks: z
    .array(z.object({ index: z.number().int().min(0), sizeBytes: z.number().int().positive() }))
    .min(1)
    .max(200),
});

export type ProbeResult = z.infer<typeof probeSchema>;

const MEDIA_ERRORS: Record<string, string> = {
  NO_AUDIO: 'This video has no audio track, so there is nothing to transcribe. Upload a version with sound.',
  NO_VIDEO: 'This file has no video stream. Upload a video file.',
  DURATION_INVALID: 'The duration of this video could not be determined. The file may be damaged.',
};

const toError = (
  row: Pick<VideoRow, never> & {
    processing_error_code: string | null;
    processing_error: string | null;
    processing_error_stage: string | null;
    processing_error_retryable: boolean;
  },
): ProcessingErrorDto | null =>
  row.processing_error_code
    ? {
        code: row.processing_error_code,
        message: row.processing_error ?? 'Processing failed.',
        stage: (row.processing_error_stage as PipelineStage | null) ?? null,
        retryable: row.processing_error_retryable,
      }
    : null;

/**
 * Pipeline orchestration (spec sections 7 and 15). PostgreSQL holds the truth: one row per job with a
 * strict state machine; RabbitMQ only carries "look at job X" and may deliver it twice or late. Workers
 * never touch the database: they ask this service to start a job, send heartbeats, and report the result,
 * and every one of those calls is fenced by (worker, attempt) so a stale worker cannot overwrite a newer one.
 */
export class ProcessingService {
  private readonly logger = getLogger().child({ component: 'processing' });
  private timer: NodeJS.Timeout | undefined;
  private reconciling = false;

  constructor(
    private readonly deps: {
      sequelize: Sequelize;
      storage: StorageProvider;
      usage: UsageService;
      entitlements: EntitlementsService;
      transcripts: TranscriptsService;
      scenes: ScenesService;
      highlights: HighlightsService;
      config: ProcessingConfig;
    },
  ) {}

  private get sql() {
    return this.deps.sequelize;
  }

  /** Which optional stages this deployment runs. */
  private get flags(): StageFlags {
    const c = this.deps.config;
    return { transcription: c.transcriptionEnabled, scenes: c.scenesEnabled, visualAnalysis: c.visualAnalysisEnabled, highlights: c.highlightsEnabled };
  }

  private jobRef(job: Pick<JobRow, 'workspace_id' | 'source_video_id' | 'run'>, video: Pick<VideoRow, 'project_id'>) {
    return { workspaceId: job.workspace_id, videoId: job.source_video_id, projectId: video.project_id, run: job.run };
  }

  private async durationOf(videoId: string): Promise<number> {
    const [meta] = await this.sql.query<{ duration_seconds: string }>(
      `SELECT duration_seconds FROM video_metadata WHERE source_video_id = :videoId`,
      { replacements: { videoId }, type: QueryTypes.SELECT },
    );
    return Number(meta?.duration_seconds ?? 0);
  }

  /**
   * Called inside the transaction that completes a stage: queues the next stage's job (and its message), or, after the
   * last stage, marks the video READY. The stage list comes from configuration, so stages can be switched on or off.
   */
  private async advance(job: JobRow, video: VideoRow, tx: Transaction): Promise<void> {
    const next = nextStage(this.flags, job.stage);
    if (!next) {
      await this.sql.query(
        `UPDATE source_videos SET processing_status = 'READY', updated_at = now() WHERE id = :videoId AND processing_run = :run`,
        { replacements: { videoId: video.id, run: job.run }, transaction: tx },
      );
      return;
    }
    const [created] = await this.sql.query<{ id: string }>(
      `INSERT INTO processing_jobs (workspace_id, source_video_id, stage, run, max_attempts)
       VALUES (:workspaceId, :videoId, :stage, :run, :max)
       ON CONFLICT (source_video_id, stage, run) DO UPDATE SET updated_at = now()
       RETURNING id`,
      {
        replacements: { workspaceId: video.workspace_id, videoId: video.id, stage: next, run: job.run, max: this.deps.config.maxAttempts },
        type: QueryTypes.SELECT,
        transaction: tx,
      },
    );
    await this.publishJob(created!.id, next, { workspaceId: video.workspace_id, videoId: video.id }, tx);
  }

  /** Quota is charged when the LAST stage completes, so a video that fails anywhere before that costs nothing. */
  private isLast(stage: PipelineStage): boolean {
    return nextStage(this.flags, stage) === null;
  }

  // ---- starting a run -----------------------------------------------------------

  /**
   * Begins a new pipeline run for an uploaded video. Call inside the transaction that marks the upload
   * complete (or restarts processing): the job and its queue message commit together or not at all.
   */
  async enqueueRun(workspaceId: string, videoId: string, tx: Transaction): Promise<{ run: number; jobId: string }> {
    const [video] = await this.sql.query<{ processing_run: number }>(
      `UPDATE source_videos
          SET processing_run = processing_run + 1, processing_status = 'QUEUED',
              processing_error_code = NULL, processing_error = NULL, processing_error_stage = NULL,
              processing_error_retryable = false, usage_reservation_id = NULL, updated_at = now()
        WHERE id = :videoId AND workspace_id = :workspaceId
        RETURNING processing_run`,
      { replacements: { videoId, workspaceId }, type: QueryTypes.SELECT, transaction: tx },
    );
    if (!video) throw new NotFoundError('Video not found');
    const run = video.processing_run;
    await this.sql.query(`DELETE FROM transcript_chunks WHERE source_video_id = :videoId`, { replacements: { videoId }, transaction: tx });

    const [job] = await this.sql.query<{ id: string }>(
      `INSERT INTO processing_jobs (workspace_id, source_video_id, stage, run, max_attempts)
       VALUES (:workspaceId, :videoId, 'metadata', :run, :max) RETURNING id`,
      { replacements: { workspaceId, videoId, run, max: this.deps.config.maxAttempts }, type: QueryTypes.SELECT, transaction: tx },
    );
    await this.publishJob(job!.id, 'metadata', { workspaceId, videoId }, tx);
    await this.event(tx, { workspaceId, videoId, jobId: job!.id, run, stage: 'metadata', type: 'queued', message: 'Queued for processing' });
    return { run, jobId: job!.id };
  }

  private async publishJob(
    jobId: string,
    stage: PipelineStage,
    ids: { workspaceId: string; videoId: string },
    tx: Transaction,
    delayMs = 0,
  ): Promise<void> {
    const event = await enqueueOutboxEvent(
      { aggregateType: 'processing_job', aggregateId: jobId, topic: stage, payload: { jobId, stage, ...ids } },
      tx,
    );
    if (delayMs > 0) {
      await event.update({ availableAt: new Date(Date.now() + delayMs) }, { transaction: tx });
    }
  }

  private async event(
    tx: Transaction | undefined,
    e: { workspaceId: string; videoId: string; jobId?: string; run: number; stage?: PipelineStage; type: string; message: string; data?: object },
  ): Promise<void> {
    await this.sql.query(
      `INSERT INTO processing_events (workspace_id, source_video_id, job_id, run, stage, type, message, data)
       VALUES (:workspaceId, :videoId, :jobId, :run, :stage, :type, :message, :data::jsonb)`,
      {
        replacements: {
          workspaceId: e.workspaceId,
          videoId: e.videoId,
          jobId: e.jobId ?? null,
          run: e.run,
          stage: e.stage ?? null,
          type: e.type,
          message: e.message.slice(0, 1000),
          data: e.data ? JSON.stringify(e.data) : null,
        },
        transaction: tx,
      },
    );
  }

  // ---- worker protocol -----------------------------------------------------------

  async startJob(jobId: string, workerId: string): Promise<StartResult> {
    const job = await this.findJob(jobId);
    if (!job) throw new NotFoundError('Job not found');
    if (job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'CANCELLED') {
      return { action: 'skip', reason: job.status.toLowerCase() };
    }

    const video = await this.findVideo(job.source_video_id);
    if (!video || video.processing_run !== job.run) return { action: 'skip', reason: 'superseded' };

    // Atomic claim. A duplicate delivery, or a second worker, loses here and simply skips.
    const [claimed] = await this.sql.query<JobRow>(
      `UPDATE processing_jobs
          SET status = 'PROCESSING', attempt = attempt + 1, worker_id = :workerId, progress = 0,
              started_at = COALESCE(started_at, now()), heartbeat_at = now(),
              error_code = NULL, error_message = NULL, updated_at = now()
        WHERE id = :jobId AND status IN ('QUEUED','RETRYING')
        RETURNING *`,
      { replacements: { jobId, workerId }, type: QueryTypes.SELECT },
    );
    if (!claimed) return { action: 'skip', reason: 'in_progress' };

    await this.sql.query(
      `UPDATE source_videos SET processing_status = 'PROCESSING', updated_at = now()
        WHERE id = :videoId AND processing_status = 'QUEUED'`,
      { replacements: { videoId: video.id } },
    );
    await this.event(undefined, {
      workspaceId: video.workspace_id,
      videoId: video.id,
      jobId,
      run: job.run,
      stage: job.stage,
      type: 'started',
      message: claimed.attempt > 1 ? `Started ${job.stage} (attempt ${claimed.attempt})` : `Started ${job.stage}`,
    });

    try {
      const input = await this.buildInput(claimed, video);
      return {
        action: 'run',
        jobId,
        stage: job.stage,
        run: job.run,
        attempt: claimed.attempt,
        maxAttempts: claimed.max_attempts,
        input,
      };
    } catch (err) {
      // Could not even prepare the job (storage down?). Hand it back through the normal retry path.
      this.logger.error({ jobId, err }, 'could not prepare job input');
      await this.failJob(jobId, { workerId, attempt: claimed.attempt }, {
        code: 'PREPARE_FAILED',
        message: 'Could not prepare the job; storage may be unavailable.',
        retryable: true,
      });
      return { action: 'skip', reason: 'retry_scheduled' };
    }
  }

  private async buildInput(job: JobRow, video: VideoRow): Promise<Record<string, unknown>> {
    const { storage, config } = this.deps;
    const inputUrl = await storage.getWorkerUrl('GET', video.storage_key, { expiresInSeconds: config.workerUrlTtlSeconds });
    if (job.stage === 'metadata') return { inputUrl, expectedSizeBytes: Number(video.size_bytes) };

    if (job.stage === 'scenes') {
      return { inputUrl, durationSeconds: await this.durationOf(video.id), ...this.deps.scenes.detectionParams() };
    }
    if (job.stage === 'visual-analysis') {
      return { frames: await this.deps.scenes.visualInput(this.jobRef(job, video)) };
    }
    if (job.stage === 'highlights') return this.deps.highlights.input(this.jobRef(job, video));

    if (job.stage === 'transcription') {
      const artifacts = await this.sql.query<{ chunk_index: number; start_seconds: string; duration_seconds: string; storage_key: string }>(
        `SELECT chunk_index, start_seconds, duration_seconds, storage_key FROM media_artifacts
          WHERE source_video_id = :videoId AND kind = 'AUDIO' AND run = :run ORDER BY chunk_index`,
        { replacements: { videoId: video.id, run: job.run }, type: QueryTypes.SELECT },
      );
      if (!artifacts.length) throw new Error('no audio to transcribe');
      const done = await this.deps.transcripts.doneChunks(video.id, job.run);
      return {
        chunks: await Promise.all(
          artifacts.map(async (a) => ({
            index: a.chunk_index,
            startSeconds: Number(a.start_seconds),
            durationSeconds: Number(a.duration_seconds),
            // Chunks already transcribed are not sent again: the provider bills per audio minute.
            done: done.has(a.chunk_index),
            downloadUrl: done.has(a.chunk_index)
              ? null
              : await storage.getWorkerUrl('GET', a.storage_key, { expiresInSeconds: config.workerUrlTtlSeconds }),
          })),
        ),
      };
    }

    const chunks = job.input?.chunks;
    if (!chunks?.length) throw new Error('audio job has no chunk plan');
    const withUrls = await Promise.all(
      chunks.map(async (c) => ({
        ...c,
        uploadUrl: await storage.getWorkerUrl('PUT', audioChunkKey(video.workspace_id, video.project_id, video.id, job.run, c.index), {
          expiresInSeconds: config.workerUrlTtlSeconds,
          contentType: 'audio/flac',
        }),
      })),
    );
    return { inputUrl, format: 'flac', sampleRate: 16_000, channels: 1, uploadContentType: 'audio/flac', chunks: withUrls };
  }

  /** Heartbeat + progress. `continue: false` tells the worker to stop (cancelled, superseded, or taken over). */
  async reportProgress(jobId: string, claim: Claim, progress: number): Promise<{ continue: boolean; reason?: string }> {
    const rows = await this.sql.query<{ id: string }>(
      `UPDATE processing_jobs
          SET progress = GREATEST(progress, :progress), heartbeat_at = now(), updated_at = now()
        WHERE id = :jobId AND status = 'PROCESSING' AND worker_id = :workerId AND attempt = :attempt
        RETURNING id`,
      {
        replacements: { jobId, workerId: claim.workerId, attempt: claim.attempt, progress: Math.max(0, Math.min(99, Math.round(progress))) },
        type: QueryTypes.SELECT,
      },
    );
    if (rows.length) return { continue: true };
    const job = await this.findJob(jobId);
    return { continue: false, reason: job ? job.status.toLowerCase() : 'gone' };
  }

  async completeJob(jobId: string, claim: Claim, result: unknown): Promise<{ status: 'completed' | 'failed' }> {
    const job = await this.requireClaimed(jobId, claim);
    const video = (await this.findVideo(job.source_video_id))!;
    if (job.stage === 'metadata') return this.completeMetadata(job, video, claim, result);
    if (job.stage === 'audio') return this.completeAudio(job, video, claim, result);
    if (job.stage === 'scenes') return this.completeScenes(job, video, claim, result);
    if (job.stage === 'visual-analysis') return this.completeVisual(job, video, claim);
    if (job.stage === 'highlights') return this.completeHighlights(job, video, claim);
    return this.completeTranscription(job, video, claim);
  }

  /**
   * One transcribed chunk. Stored immediately so a retry of this job (after a crash or a provider hiccup) skips
   * it instead of paying for the same audio twice. Fenced like every other worker call.
   */
  async submitChunk(jobId: string, claim: Claim, index: number, raw: unknown): Promise<{ stored: true }> {
    const job = await this.requireClaimed(jobId, claim);
    if (job.stage !== 'transcription') throw new AppError(409, 'WRONG_STAGE', 'This job does not accept transcript chunks.');
    const parsed = chunkBodySchema.safeParse(raw);
    if (!parsed.success) throw new AppError(422, 'VALIDATION_ERROR', 'The transcript chunk is malformed.');

    const [plan] = await this.sql.query<{ start_seconds: string; duration_seconds: string; owned_start_seconds: string; owned_end_seconds: string }>(
      `SELECT start_seconds, duration_seconds, owned_start_seconds, owned_end_seconds FROM media_artifacts
        WHERE source_video_id = :videoId AND kind = 'AUDIO' AND run = :run AND chunk_index = :index`,
      { replacements: { videoId: job.source_video_id, run: job.run, index }, type: QueryTypes.SELECT },
    );
    if (!plan) throw new NotFoundError('No such audio chunk');
    try {
      await this.deps.transcripts.storeChunk(
        { workspaceId: job.workspace_id, videoId: job.source_video_id, run: job.run },
        {
          index,
          startSeconds: Number(plan.start_seconds),
          durationSeconds: Number(plan.duration_seconds),
          ownedStartSeconds: Number(plan.owned_start_seconds),
          ownedEndSeconds: Number(plan.owned_end_seconds),
        },
        parsed.data,
      );
    } catch (err) {
      if (err instanceof InvalidWordsError) throw new AppError(422, 'INVALID_TRANSCRIPT', `The transcript chunk was rejected: ${err.message}.`);
      throw err;
    }
    return { stored: true };
  }

  private async completeTranscription(job: JobRow, video: VideoRow, claim: Claim): Promise<{ status: 'completed' | 'failed' }> {
    const [meta] = await this.sql.query<{ duration_seconds: string }>(
      `SELECT duration_seconds FROM video_metadata WHERE source_video_id = :videoId`,
      { replacements: { videoId: video.id }, type: QueryTypes.SELECT },
    );
    const durationSeconds = Number(meta?.duration_seconds ?? 0);

    // Every chunk must be in before we charge: a job that will be retried must not have settled the quota already
    // (settling is idempotent, so a retried completion cannot double-charge, but it also cannot be undone).
    const [{ n: planned } = { n: 0 }] = await this.sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM media_artifacts WHERE source_video_id = :videoId AND kind = 'AUDIO' AND run = :run`,
      { replacements: { videoId: video.id, run: job.run }, type: QueryTypes.SELECT },
    );
    const received = (await this.deps.transcripts.doneChunks(video.id, job.run)).size;
    if (planned === 0 || received < planned) {
      await this.failJob(job.id, claim, {
        code: 'CHUNKS_MISSING',
        message: `Only ${received} of ${planned} transcript chunks were received.`,
        retryable: true,
      });
      return { status: 'failed' };
    }
    if (this.isLast('transcription')) await this.settleUsage(video, durationSeconds);

    let missing: number[] | null = null;
    let summary = { wordCount: 0, segmentCount: 0 };
    await this.sql.transaction(async (tx) => {
      const merged = await this.deps.transcripts.finalize(tx, {
        workspaceId: video.workspace_id,
        videoId: video.id,
        run: job.run,
        durationSeconds,
      });
      if ('missing' in merged) {
        missing = merged.missing;
        return;
      }
      summary = merged;
      await this.finishJob(job.id, 'COMPLETED', tx);
      await this.advance(job, video, tx);
      await this.event(tx, {
        workspaceId: video.workspace_id,
        videoId: video.id,
        jobId: job.id,
        run: job.run,
        stage: 'transcription',
        type: 'completed',
        message: summary.wordCount ? `Transcribed ${summary.wordCount.toLocaleString('en-US')} words` : 'Transcribed: no speech was detected',
      });
    });
    if (missing) {
      await this.failJob(job.id, claim, {
        code: 'CHUNKS_MISSING',
        message: `Transcript chunks ${(missing as number[]).join(', ')} were not received.`,
        retryable: true,
      });
      return { status: 'failed' };
    }
    return { status: 'completed' };
  }

  // ---- scenes (stage 5) ---------------------------------------------------------------------

  /** Upload URLs for frames 0..count-1. Asked for once the worker knows how many frames it kept. */
  async frameUrls(jobId: string, raw: unknown): Promise<{ urls: { index: number; uploadUrl: string }[] }> {
    const parsed = frameUrlsBodySchema.safeParse(raw);
    if (!parsed.success) throw new AppError(422, 'VALIDATION_ERROR', 'workerId, attempt and count are required');
    const job = await this.requireClaimed(jobId, { workerId: parsed.data.workerId, attempt: parsed.data.attempt });
    if (job.stage !== 'scenes') throw new AppError(409, 'WRONG_STAGE', 'This job does not take frames.');
    const video = (await this.findVideo(job.source_video_id))!;
    if (parsed.data.count > this.deps.config.maxFrames) throw new AppError(422, 'TOO_MANY_FRAMES', `At most ${this.deps.config.maxFrames} frames.`);
    return { urls: await this.deps.scenes.frameUploadUrls(this.jobRef(job, video), parsed.data.count) };
  }

  private async completeScenes(job: JobRow, video: VideoRow, claim: Claim, raw: unknown): Promise<{ status: 'completed' | 'failed' }> {
    const parsed = scenesResultSchema.safeParse(raw);
    if (!parsed.success) return this.permanentFailure(job, claim, 'BAD_WORKER_RESULT', 'The worker returned an unreadable scene result.', true);
    const duration = await this.durationOf(video.id);

    let checked;
    try {
      checked = validateScenes(parsed.data, duration, this.deps.config.maxFrames);
    } catch (err) {
      if (err instanceof InvalidScenesError) {
        return this.permanentFailure(job, claim, 'BAD_WORKER_RESULT', `The scene result was not usable: ${err.message}.`, true);
      }
      throw err;
    }

    const ref = this.jobRef(job, video);
    // Never trust the worker's word that the frames were uploaded.
    const bad = await this.deps.scenes.verifyFramesStored(ref, checked.frames);
    if (bad) {
      await this.failJob(job.id, claim, { code: 'ARTIFACT_MISSING', message: `Frame ${bad.index} was not found in storage with the reported size.`, retryable: true });
      return { status: 'failed' };
    }

    if (this.isLast('scenes')) await this.settleUsage(video, duration);
    let summary = { sceneCount: 0, frameCount: 0, selected: 0 };
    await this.sql.transaction(async (tx) => {
      summary = await this.deps.scenes.persist(tx, ref, checked, this.deps.config.visualAnalysisEnabled, duration);
      await this.finishJob(job.id, 'COMPLETED', tx);
      await this.advance(job, video, tx);
      await this.event(tx, {
        workspaceId: video.workspace_id,
        videoId: video.id,
        jobId: job.id,
        run: job.run,
        stage: 'scenes',
        type: 'completed',
        message: `Found ${summary.sceneCount} scene${summary.sceneCount === 1 ? '' : 's'} and kept ${summary.frameCount} frame${summary.frameCount === 1 ? '' : 's'}`,
      });
    });
    return { status: 'completed' };
  }

  // ---- visual analysis (stage 6) ----------------------------------------------------------------

  /** One frame's analysis. Stored at once so a retried job does not pay a vision model twice for the same picture. */
  async submitAnalysis(jobId: string, frameId: string, raw: unknown): Promise<{ stored: true }> {
    const parsed = analysisBodySchema.safeParse(raw);
    if (!parsed.success) throw new AppError(422, 'VALIDATION_ERROR', 'The analysis body is malformed.');
    const job = await this.requireClaimed(jobId, { workerId: parsed.data.workerId, attempt: parsed.data.attempt });
    if (job.stage !== 'visual-analysis') throw new AppError(409, 'WRONG_STAGE', 'This job does not take frame analyses.');
    const video = (await this.findVideo(job.source_video_id))!;
    try {
      const stored = await this.deps.scenes.saveAnalysis(this.jobRef(job, video), frameId, parsed.data);
      if (!stored) throw new NotFoundError('No such frame to analyse');
    } catch (err) {
      if (err instanceof InvalidAnalysisError) throw new AppError(422, 'INVALID_ANALYSIS', `The analysis was rejected: ${err.message}.`);
      throw err;
    }
    return { stored: true };
  }

  private async completeVisual(job: JobRow, video: VideoRow, claim: Claim): Promise<{ status: 'completed' | 'failed' }> {
    const ref = this.jobRef(job, video);
    const pending = await this.deps.scenes.pendingAnalysis(ref);
    if (pending > 0) {
      await this.failJob(job.id, claim, { code: 'ANALYSIS_INCOMPLETE', message: `${pending} frame${pending === 1 ? '' : 's'} still have no analysis.`, retryable: true });
      return { status: 'failed' };
    }
    if (this.isLast('visual-analysis')) await this.settleUsage(video, await this.durationOf(video.id));
    await this.sql.transaction(async (tx) => {
      await this.finishJob(job.id, 'COMPLETED', tx);
      await this.advance(job, video, tx);
      const summary = await this.deps.scenes.summary(video.workspace_id, video.id);
      await this.event(tx, {
        workspaceId: video.workspace_id,
        videoId: video.id,
        jobId: job.id,
        run: job.run,
        stage: 'visual-analysis',
        type: 'completed',
        message: `Analysed ${summary?.analyzedCount ?? 0} of ${summary?.selectedCount ?? 0} selected frames`,
      });
    });
    return { status: 'completed' };
  }

  // ---- highlights (stage 7) -------------------------------------------------------------------

  /** One transcript window's proposals. Stored at once so a retried job does not pay a language model twice for it. */
  async submitWindow(jobId: string, index: number, raw: unknown): Promise<{ stored: true }> {
    const parsed = windowBodySchema.safeParse(raw);
    if (!parsed.success) throw new AppError(422, 'VALIDATION_ERROR', 'The window answer is malformed.');
    const job = await this.requireClaimed(jobId, { workerId: parsed.data.workerId, attempt: parsed.data.attempt });
    if (job.stage !== 'highlights') throw new AppError(409, 'WRONG_STAGE', 'This job does not take highlight windows.');
    const video = (await this.findVideo(job.source_video_id))!;
    try {
      if (!(await this.deps.highlights.saveWindow(this.jobRef(job, video), index, parsed.data))) throw new NotFoundError('No such transcript window');
    } catch (err) {
      if (err instanceof InvalidWindowError) throw new AppError(422, 'INVALID_WINDOW', `The window answer was rejected: ${err.message}.`);
      throw err;
    }
    return { stored: true };
  }

  private async completeHighlights(job: JobRow, video: VideoRow, claim: Claim): Promise<{ status: 'completed' | 'failed' }> {
    const ref = this.jobRef(job, video);
    const missing = await this.deps.highlights.missingWindows(ref);
    if (missing > 0) {
      await this.failJob(job.id, claim, { code: 'HIGHLIGHTS_INCOMPLETE', message: `${missing} transcript section${missing === 1 ? '' : 's'} still have no answer.`, retryable: true });
      return { status: 'failed' };
    }
    let blocked = false;
    // Validate first, charge only if the stage will really complete: a job about to be retried must not have settled the quota.
    await this.sql.transaction(async (tx) => {
      const outcome = await this.deps.highlights.persist(tx, ref);
      if (outcome.allFailed) {
        blocked = true;
        return;
      }
      if (this.isLast('highlights')) await this.settleUsage(video, await this.durationOf(video.id));
      await this.finishJob(job.id, 'COMPLETED', tx);
      await this.advance(job, video, tx);
      await this.event(tx, {
        workspaceId: video.workspace_id,
        videoId: video.id,
        jobId: job.id,
        run: job.run,
        stage: 'highlights',
        type: 'completed',
        message: outcome.count ? `Found ${outcome.count} highlight${outcome.count === 1 ? '' : 's'}` : 'No suitable highlights were found',
      });
    });
    if (blocked) {
      await this.failJob(job.id, claim, { code: 'HIGHLIGHTS_UNAVAILABLE', message: 'The highlight model could not analyse any part of the transcript.', retryable: true });
      return { status: 'failed' };
    }
    return { status: 'completed' };
  }

  /** Records the real processing time against the quota reservation made after probing. Idempotent. */
  private async settleUsage(video: VideoRow, durationSeconds: number): Promise<void> {
    if (!video.usage_reservation_id) return;
    await this.deps.usage.settle(video.workspace_id, video.usage_reservation_id, Math.ceil(durationSeconds));
  }

  private async requireClaimed(jobId: string, claim: Claim): Promise<JobRow> {
    const job = await this.findJob(jobId);
    if (!job) throw new NotFoundError('Job not found');
    if (job.status !== 'PROCESSING' || job.worker_id !== claim.workerId || job.attempt !== claim.attempt) {
      throw new AppError(409, 'JOB_NOT_ACTIVE', 'This job is not active for this worker (cancelled, retried or taken over).');
    }
    return job;
  }

  private async completeMetadata(job: JobRow, video: VideoRow, claim: Claim, raw: unknown): Promise<{ status: 'completed' | 'failed' }> {
    const parsed = probeSchema.safeParse(raw);
    if (!parsed.success) {
      return this.permanentFailure(job, claim, 'BAD_WORKER_RESULT', 'The worker returned an unreadable probe result.', true);
    }
    const probe = parsed.data;
    const { config } = this.deps;

    // Defence in depth: never trust the worker's verdict, re-check what matters.
    if (!(probe.durationSeconds > 0)) return this.permanentFailure(job, claim, 'DURATION_INVALID', MEDIA_ERRORS.DURATION_INVALID!, false);
    if (probe.width === null || probe.height === null) return this.permanentFailure(job, claim, 'NO_VIDEO', MEDIA_ERRORS.NO_VIDEO!, false);
    if (!probe.hasAudio) return this.permanentFailure(job, claim, 'NO_AUDIO', MEDIA_ERRORS.NO_AUDIO!, false);
    if (probe.durationSeconds > config.maxVideoDurationSeconds) {
      const hours = Math.round((config.maxVideoDurationSeconds / 3600) * 10) / 10;
      return this.permanentFailure(job, claim, 'VIDEO_TOO_LONG', `Videos longer than ${hours} hours are not supported.`, false);
    }

    // Quota: hold the processing time now that the real duration is known. Idempotent per run.
    const seconds = Math.ceil(probe.durationSeconds);
    let reservationId: string;
    try {
      const reservation = await this.deps.usage.reserve({
        workspaceId: job.workspace_id,
        metric: USAGE_METRICS.PROCESSING_SECONDS,
        quantity: seconds,
        idempotencyKey: `ingest:${video.id}:${job.run}`,
      });
      reservationId = reservation.id;
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 402) {
        const message =
          err.code === 'QUOTA_EXCEEDED'
            ? 'Not enough processing time left on your plan for this video. Upgrade your plan or wait for it to renew, then press Retry.'
            : 'An active plan is required to process this video. Choose a plan in Billing, then press Retry.';
        await this.sql.transaction(async (tx) => {
          await this.saveProbe(job, probe, tx);
          await this.finishJob(job.id, 'COMPLETED', tx);
          await this.failVideo(job, video, { code: err.code, message, retryable: true }, tx);
        });
        return { status: 'failed' };
      }
      throw err;
    }

    const chunks = planAudioChunks(probe.durationSeconds, config.audioChunkSeconds, config.transcriptionEnabled ? config.audioOverlapSeconds : 0);
    await this.sql.transaction(async (tx) => {
      await this.saveProbe(job, probe, tx);
      await this.finishJob(job.id, 'COMPLETED', tx);
      await this.sql.query(`UPDATE source_videos SET usage_reservation_id = :reservationId, updated_at = now() WHERE id = :videoId`, {
        replacements: { reservationId, videoId: video.id },
        transaction: tx,
      });
      const [next] = await this.sql.query<{ id: string }>(
        `INSERT INTO processing_jobs (workspace_id, source_video_id, stage, run, max_attempts, input)
         VALUES (:workspaceId, :videoId, 'audio', :run, :max, :input::jsonb)
         ON CONFLICT (source_video_id, stage, run) DO UPDATE SET updated_at = now()
         RETURNING id`,
        {
          replacements: {
            workspaceId: job.workspace_id,
            videoId: video.id,
            run: job.run,
            max: config.maxAttempts,
            input: JSON.stringify({ chunks }),
          },
          type: QueryTypes.SELECT,
          transaction: tx,
        },
      );
      await this.publishJob(next!.id, 'audio', { workspaceId: job.workspace_id, videoId: video.id }, tx);
      await this.event(tx, {
        workspaceId: job.workspace_id,
        videoId: video.id,
        jobId: job.id,
        run: job.run,
        stage: 'metadata',
        type: 'completed',
        message: `Inspected video: ${formatDuration(probe.durationSeconds)}, ${probe.width}x${probe.height}`,
      });
    });
    return { status: 'completed' };
  }

  private async saveProbe(job: JobRow, p: ProbeResult, tx: Transaction): Promise<void> {
    await this.sql.query(
      `INSERT INTO video_metadata (source_video_id, workspace_id, duration_seconds, container, width, height, frame_rate,
                                   bitrate, rotation, video_codec, audio_codec, audio_channels, audio_sample_rate,
                                   has_audio, size_bytes, streams, probed_at)
       VALUES (:videoId, :workspaceId, :duration, :container, :width, :height, :frameRate, :bitrate, :rotation,
               :videoCodec, :audioCodec, :audioChannels, :audioSampleRate, :hasAudio, :sizeBytes, :streams::jsonb, now())
       ON CONFLICT (source_video_id) DO UPDATE SET
         duration_seconds = EXCLUDED.duration_seconds, container = EXCLUDED.container, width = EXCLUDED.width,
         height = EXCLUDED.height, frame_rate = EXCLUDED.frame_rate, bitrate = EXCLUDED.bitrate,
         rotation = EXCLUDED.rotation, video_codec = EXCLUDED.video_codec, audio_codec = EXCLUDED.audio_codec,
         audio_channels = EXCLUDED.audio_channels, audio_sample_rate = EXCLUDED.audio_sample_rate,
         has_audio = EXCLUDED.has_audio, size_bytes = EXCLUDED.size_bytes, streams = EXCLUDED.streams, probed_at = now()`,
      {
        replacements: {
          videoId: job.source_video_id,
          workspaceId: job.workspace_id,
          duration: p.durationSeconds,
          container: p.container,
          width: p.width,
          height: p.height,
          frameRate: p.frameRate,
          bitrate: p.bitrate,
          rotation: p.rotation,
          videoCodec: p.videoCodec,
          audioCodec: p.audioCodec,
          audioChannels: p.audioChannels,
          audioSampleRate: p.audioSampleRate,
          hasAudio: p.hasAudio,
          sizeBytes: p.sizeBytes,
          streams: JSON.stringify(p.streams),
        },
        transaction: tx,
      },
    );
  }

  private async completeAudio(job: JobRow, video: VideoRow, claim: Claim, raw: unknown): Promise<{ status: 'completed' | 'failed' }> {
    const parsed = audioResultSchema.safeParse(raw);
    const plan = job.input?.chunks ?? [];
    if (!parsed.success || parsed.data.chunks.length !== plan.length) {
      return this.permanentFailure(job, claim, 'BAD_WORKER_RESULT', 'The worker returned an unreadable audio result.', true);
    }
    const result = parsed.data;

    // Trust but verify: every chunk must really be in storage with the size the worker claims.
    const sizes = new Map(result.chunks.map((c) => [c.index, c.sizeBytes]));
    for (const chunk of plan) {
      const key = audioChunkKey(video.workspace_id, video.project_id, video.id, job.run, chunk.index);
      let meta;
      try {
        meta = await this.deps.storage.getObjectMetadata(key);
      } catch (err) {
        if (err instanceof StorageError) throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Storage is temporarily unavailable.', { cause: err });
        throw err;
      }
      if (!meta || meta.size !== sizes.get(chunk.index)) {
        return this.failJob(job.id, claim, {
          code: 'ARTIFACT_MISSING',
          message: `Audio chunk ${chunk.index} was not found in storage with the reported size.`,
          retryable: true,
        }).then(() => ({ status: 'failed' as const }));
      }
    }

    // Without transcription this is the last stage, so settle the real processing time now (idempotent, so a
    // retried completion cannot double-charge). With transcription, settling waits until the transcript exists.
    if (this.isLast('audio')) {
      const [meta] = await this.sql.query<{ duration_seconds: string }>(
        `SELECT duration_seconds FROM video_metadata WHERE source_video_id = :videoId`,
        { replacements: { videoId: video.id }, type: QueryTypes.SELECT },
      );
      await this.settleUsage(video, Number(meta?.duration_seconds ?? 0));
    }

    await this.sql.transaction(async (tx) => {
      await this.sql.query(`DELETE FROM media_artifacts WHERE source_video_id = :videoId AND kind = 'AUDIO' AND run = :run`, {
        replacements: { videoId: video.id, run: job.run },
        transaction: tx,
      });
      for (const chunk of plan) {
        await this.sql.query(
          `INSERT INTO media_artifacts (workspace_id, source_video_id, job_id, kind, run, chunk_index, storage_key,
                                        start_seconds, duration_seconds, owned_start_seconds, owned_end_seconds,
                                        size_bytes, format, sample_rate, channels)
           VALUES (:workspaceId, :videoId, :jobId, 'AUDIO', :run, :index, :key, :start, :duration, :ownedStart, :ownedEnd,
                   :size, :format, :rate, :channels)`,
          {
            replacements: {
              workspaceId: video.workspace_id,
              videoId: video.id,
              jobId: job.id,
              run: job.run,
              index: chunk.index,
              key: audioChunkKey(video.workspace_id, video.project_id, video.id, job.run, chunk.index),
              start: chunk.startSeconds,
              duration: chunk.durationSeconds,
              ownedStart: chunk.ownedStartSeconds,
              ownedEnd: chunk.ownedEndSeconds,
              size: sizes.get(chunk.index),
              format: result.format,
              rate: result.sampleRate,
              channels: result.channels,
            },
            transaction: tx,
          },
        );
      }
      await this.finishJob(job.id, 'COMPLETED', tx);
      await this.advance(job, video, tx);
      await this.event(tx, {
        workspaceId: video.workspace_id,
        videoId: video.id,
        jobId: job.id,
        run: job.run,
        stage: 'audio',
        type: 'completed',
        message: `Extracted audio in ${plan.length} chunk${plan.length === 1 ? '' : 's'}`,
      });
    });
    return { status: 'completed' };
  }

  /**
   * A worker reports an error. Transient faults are retried with backoff up to max attempts (the retry is a
   * new outbox message with a delay, so it survives restarts); anything else fails the video with a reason.
   */
  async failJob(
    jobId: string,
    claim: Claim,
    failure: { code: string; message: string; retryable: boolean },
  ): Promise<{ retry: boolean; delayMs?: number }> {
    const job = await this.requireClaimed(jobId, claim);
    return this.applyFailure(job, failure);
  }

  private async applyFailure(job: JobRow, failure: { code: string; message: string; retryable: boolean }) {
    const video = await this.findVideo(job.source_video_id);
    if (!video) return { retry: false };
    const message = failure.message.slice(0, 1000);

    if (failure.retryable && job.attempt < job.max_attempts) {
      const delayMs = retryDelayMs(job.attempt);
      const moved = await this.sql.transaction(async (tx) => {
        const rows = await this.sql.query<{ id: string }>(
          `UPDATE processing_jobs SET status = 'RETRYING', error_code = :code, error_message = :message, worker_id = NULL, updated_at = now()
            WHERE id = :jobId AND status = 'PROCESSING' AND attempt = :attempt RETURNING id`,
          { replacements: { jobId: job.id, code: failure.code, message, attempt: job.attempt }, type: QueryTypes.SELECT, transaction: tx },
        );
        if (!rows.length) return false;
        await this.publishJob(job.id, job.stage, { workspaceId: job.workspace_id, videoId: video.id }, tx, delayMs);
        await this.event(tx, {
          workspaceId: job.workspace_id,
          videoId: video.id,
          jobId: job.id,
          run: job.run,
          stage: job.stage,
          type: 'retrying',
          message: `${message} Retrying in ${Math.round(delayMs / 1000)}s (attempt ${job.attempt + 1} of ${job.max_attempts}).`,
          data: { code: failure.code },
        });
        return true;
      });
      return moved ? { retry: true, delayMs } : { retry: false };
    }

    await this.sql.transaction(async (tx) => {
      const rows = await this.sql.query<{ id: string }>(
        `UPDATE processing_jobs SET status = 'FAILED', error_code = :code, error_message = :message, finished_at = now(), updated_at = now()
          WHERE id = :jobId AND status IN ('PROCESSING','RETRYING') RETURNING id`,
        { replacements: { jobId: job.id, code: failure.code, message }, type: QueryTypes.SELECT, transaction: tx },
      );
      if (rows.length) {
        await this.failVideo(job, video, { code: failure.code, message, retryable: failure.retryable }, tx);
      }
    });
    await this.releaseReservation(video);
    // Remove only what the failing stage itself produced. Earlier stages' outputs (audio, paid-for transcript chunks,
    // earlier frames) stay, so Retry can resume at the failed stage instead of paying for everything again.
    await this.removeStageObjects(video, job.stage, job.run);
    return { retry: false };
  }

  private async permanentFailure(job: JobRow, claim: Claim, code: string, message: string, retryable: boolean) {
    await this.applyFailure({ ...job, attempt: claim.attempt }, { code, message, retryable: false });
    // `retryable` here describes whether the USER may press Retry later, not whether to loop automatically.
    if (retryable) {
      await this.sql.query(`UPDATE source_videos SET processing_error_retryable = true WHERE id = :id`, { replacements: { id: job.source_video_id } });
    }
    return { status: 'failed' as const };
  }

  private async finishJob(jobId: string, status: 'COMPLETED', tx: Transaction): Promise<void> {
    await this.sql.query(
      `UPDATE processing_jobs SET status = :status, progress = 100, finished_at = now(), updated_at = now() WHERE id = :jobId`,
      { replacements: { jobId, status }, transaction: tx },
    );
  }

  private async failVideo(
    job: JobRow,
    video: VideoRow,
    error: { code: string; message: string; retryable: boolean },
    tx: Transaction,
  ): Promise<void> {
    await this.sql.query(
      `UPDATE source_videos
          SET processing_status = 'FAILED', processing_error_code = :code, processing_error = :message,
              processing_error_stage = :stage, processing_error_retryable = :retryable, updated_at = now()
        WHERE id = :videoId AND processing_run = :run`,
      { replacements: { videoId: video.id, run: job.run, ...error, stage: job.stage }, transaction: tx },
    );
    await this.event(tx, {
      workspaceId: job.workspace_id,
      videoId: video.id,
      jobId: job.id,
      run: job.run,
      stage: job.stage,
      type: 'failed',
      message: error.message,
      data: { code: error.code },
    });
  }

  private async releaseReservation(video: VideoRow): Promise<void> {
    const [row] = await this.sql.query<{ usage_reservation_id: string | null }>(
      `SELECT usage_reservation_id FROM source_videos WHERE id = :id`,
      { replacements: { id: video.id }, type: QueryTypes.SELECT },
    );
    if (row?.usage_reservation_id) {
      await this.deps.usage.release(video.workspace_id, row.usage_reservation_id).catch((err) => this.logger.error({ err }, 'release failed'));
    }
  }

  // ---- user actions --------------------------------------------------------------

  async cancel(ctx: WorkspaceContext, videoId: string): Promise<VideoProcessingDto> {
    const video = await this.requireVideo(ctx.workspaceId, videoId);
    const cancelled = await this.sql.transaction(async (tx) => {
      const [locked] = await this.sql.query<VideoRow>(
        `SELECT * FROM source_videos WHERE id = :videoId AND workspace_id = :workspaceId FOR UPDATE`,
        { replacements: { videoId, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT, transaction: tx },
      );
      if (!locked || !['QUEUED', 'PROCESSING'].includes(locked.processing_status)) return null;
      await this.sql.query(
        `UPDATE processing_jobs SET status = 'CANCELLED', finished_at = now(), updated_at = now()
          WHERE source_video_id = :videoId AND run = :run AND status IN ('PENDING','QUEUED','PROCESSING','RETRYING')`,
        { replacements: { videoId, run: locked.processing_run }, transaction: tx },
      );
      await this.sql.query(
        `UPDATE source_videos SET processing_status = 'CANCELLED', processing_error_code = NULL, processing_error = NULL,
                processing_error_stage = NULL, processing_error_retryable = false, updated_at = now() WHERE id = :videoId`,
        { replacements: { videoId }, transaction: tx },
      );
      await this.sql.query(`DELETE FROM transcript_chunks WHERE source_video_id = :videoId AND run = :run`, {
        replacements: { videoId, run: locked.processing_run },
        transaction: tx,
      });
      await this.event(tx, { workspaceId: ctx.workspaceId, videoId, run: locked.processing_run, type: 'cancelled', message: 'Processing was cancelled' });
      return { run: locked.processing_run };
    });
    if (!cancelled) throw new ConflictError('This video is not being processed.');
    await this.releaseReservation(video);
    await this.removeAllObjects(video, cancelled.run);
    // A chunk or frame the worker was uploading at the moment of cancellation can land a moment later; sweep once more.
    setTimeout(() => void this.removeAllObjects(video, cancelled.run), 30_000).unref();
    return this.get(ctx, videoId);
  }

  /** Starts a fresh run (from the first stage) for a video that failed, was cancelled, or was never processed. */
  async retry(ctx: WorkspaceContext, videoId: string): Promise<VideoProcessingDto> {
    const video = await this.requireVideo(ctx.workspaceId, videoId);
    if (video.status !== 'UPLOADED') throw new AppError(409, 'VIDEO_NOT_READY', 'This video has not finished uploading.');
    if (!['NOT_STARTED', 'FAILED', 'CANCELLED'].includes(video.processing_status)) {
      throw new ConflictError(video.processing_status === 'READY' ? 'This video is already processed.' : 'This video is already being processed.');
    }
    await this.deps.entitlements.assertEntitled(ctx.workspaceId);

    // A failure in an expensive later stage resumes there: the outputs of the stages before it are still valid, and
    // re-running them (transcription above all) would pay a provider for the same work twice.
    const resumable = await this.findResumable(video);
    if (resumable) return this.resume(ctx, video, resumable);

    await this.sql.transaction(async (tx) => {
      const [locked] = await this.sql.query<VideoRow>(
        `SELECT * FROM source_videos WHERE id = :videoId AND workspace_id = :workspaceId FOR UPDATE`,
        { replacements: { videoId, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT, transaction: tx },
      );
      if (!locked || !['NOT_STARTED', 'FAILED', 'CANCELLED'].includes(locked.processing_status)) {
        throw new ConflictError('This video is already being processed.');
      }
      await this.enqueueRun(ctx.workspaceId, videoId, tx);
    });
    await this.removeAllObjects(video); // leftovers of earlier runs; the new run has written nothing yet
    return this.get(ctx, videoId);
  }

  /** Stages whose failure can be resumed: the ones that cost real money or time and sit after cheap, repeatable ones. */
  private static readonly RESUMABLE: PipelineStage[] = ['transcription', 'scenes', 'visual-analysis', 'highlights'];

  /** The failed job to resume, if the video failed in a resumable stage and every stage before it finished. */
  private async findResumable(video: VideoRow): Promise<JobRow | null> {
    if (video.processing_status !== 'FAILED') return null;
    const [failed] = await this.sql.query<JobRow>(
      `SELECT * FROM processing_jobs WHERE source_video_id = :videoId AND run = :run AND status = 'FAILED' ORDER BY created_at DESC LIMIT 1`,
      { replacements: { videoId: video.id, run: video.processing_run }, type: QueryTypes.SELECT },
    );
    if (!failed || !ProcessingService.RESUMABLE.includes(failed.stage)) return null;
    const stages = activeStages(this.flags);
    const position = stages.indexOf(failed.stage);
    if (position < 1) return null; // the stage is no longer part of the configured pipeline
    const [done] = await this.sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM processing_jobs
        WHERE source_video_id = :videoId AND run = :run AND status = 'COMPLETED' AND stage IN (:before)`,
      { replacements: { videoId: video.id, run: video.processing_run, before: stages.slice(0, position) }, type: QueryTypes.SELECT },
    );
    return done?.n === position ? failed : null;
  }

  private async resume(ctx: WorkspaceContext, video: VideoRow, failed: JobRow): Promise<VideoProcessingDto> {
    // The reservation was released when the stage failed; hold quota again (this may answer 402 if the plan is used up).
    const reservation = await this.deps.usage.reserve({
      workspaceId: video.workspace_id,
      metric: USAGE_METRICS.PROCESSING_SECONDS,
      quantity: Math.max(1, Math.ceil(await this.durationOf(video.id))),
      idempotencyKey: `ingest:${video.id}:${video.processing_run}:resume:${Date.now()}`,
    });
    try {
      await this.sql.transaction(async (tx) => {
        const [locked] = await this.sql.query<VideoRow>(
          `SELECT * FROM source_videos WHERE id = :videoId AND workspace_id = :workspaceId FOR UPDATE`,
          { replacements: { videoId: video.id, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT, transaction: tx },
        );
        if (!locked || locked.processing_status !== 'FAILED' || locked.processing_run !== failed.run) {
          throw new ConflictError('This video is already being processed.');
        }
        await this.sql.query(
          `UPDATE processing_jobs
              SET status = 'QUEUED', attempt = 0, progress = 0, worker_id = NULL, error_code = NULL, error_message = NULL,
                  finished_at = NULL, heartbeat_at = NULL, queued_at = now(), updated_at = now()
            WHERE id = :jobId AND status = 'FAILED'`,
          { replacements: { jobId: failed.id }, transaction: tx },
        );
        await this.sql.query(
          `UPDATE source_videos
              SET processing_status = 'QUEUED', processing_error_code = NULL, processing_error = NULL, processing_error_stage = NULL,
                  processing_error_retryable = false, usage_reservation_id = :reservationId, updated_at = now()
            WHERE id = :videoId`,
          { replacements: { videoId: video.id, reservationId: reservation.id }, transaction: tx },
        );
        await this.publishJob(failed.id, failed.stage, { workspaceId: video.workspace_id, videoId: video.id }, tx);
        await this.event(tx, {
          workspaceId: video.workspace_id,
          videoId: video.id,
          jobId: failed.id,
          run: failed.run,
          stage: failed.stage,
          type: 'resumed',
          message: `Resuming at ${failed.stage}; earlier stages are not repeated`,
        });
      });
    } catch (err) {
      await this.deps.usage.release(video.workspace_id, reservation.id).catch(() => undefined);
      throw err;
    }
    return this.get(ctx, video.id);
  }

  /** Called before a video is deleted: frees held quota and removes every derived object. */
  async cleanupForDelete(workspaceId: string, projectId: string, videoId: string): Promise<void> {
    const video = await this.findVideo(videoId);
    if (video) await this.releaseReservation(video);
    try {
      await this.deleteByPrefix(audioPrefix(workspaceId, projectId, videoId));
      await this.deleteByPrefix(framesPrefix(workspaceId, projectId, videoId));
      await this.deleteByPrefix(clipsPrefix(workspaceId, projectId, videoId));
    } catch (err) {
      throw err instanceof StorageError ? new AppError(503, 'STORAGE_UNAVAILABLE', 'Storage is temporarily unavailable. Try again.', { cause: err }) : err;
    }
  }

  private async deleteByPrefix(prefix: string): Promise<void> {
    const keys = await this.deps.storage.listObjects(prefix);
    if (keys.length) await this.deps.storage.deleteObjects(keys);
  }

  /**
   * Best-effort removal of extracted audio that no longer belongs to anything (cancelled or failed runs).
   * Never throws: leftovers are also removed when the video is retried or deleted, so a storage hiccup here
   * must not turn a successful cancel into an error.
   */
  private async removeAudioObjects(video: VideoRow, run?: number): Promise<void> {
    try {
      await this.deleteByPrefix(audioPrefix(video.workspace_id, video.project_id, video.id, run));
    } catch (err) {
      this.logger.warn({ videoId: video.id, run, err: (err as Error).message }, 'could not remove partial audio');
    }
  }

  private async removeFrameObjects(video: VideoRow, run?: number): Promise<void> {
    try {
      await this.deleteByPrefix(framesPrefix(video.workspace_id, video.project_id, video.id, run));
    } catch (err) {
      this.logger.warn({ videoId: video.id, run, err: (err as Error).message }, 'could not remove partial frames');
    }
  }

  private async removeAllObjects(video: VideoRow, run?: number): Promise<void> {
    await this.removeAudioObjects(video, run);
    await this.removeFrameObjects(video, run);
  }

  /** What a stage that failed for good leaves behind and nobody wants. Only its own output; see applyFailure. */
  private async removeStageObjects(video: VideoRow, stage: PipelineStage, run: number): Promise<void> {
    if (stage === 'audio') await this.removeAudioObjects(video, run);
    if (stage === 'scenes') await this.removeFrameObjects(video, run);
  }

  // ---- reads ---------------------------------------------------------------------

  async get(ctx: WorkspaceContext, videoId: string): Promise<VideoProcessingDto> {
    const [video] = await this.sql.query<
      VideoRow & { processing_error_code: string | null; processing_error: string | null; processing_error_stage: string | null; processing_error_retryable: boolean }
    >(`SELECT * FROM source_videos WHERE id = :videoId AND workspace_id = :workspaceId`, {
      replacements: { videoId, workspaceId: ctx.workspaceId },
      type: QueryTypes.SELECT,
    });
    if (!video) throw new NotFoundError('Video not found');

    const jobs = await this.sql.query<JobRow>(
      `SELECT * FROM processing_jobs WHERE source_video_id = :videoId AND run = :run`,
      { replacements: { videoId, run: video.processing_run }, type: QueryTypes.SELECT },
    );
    const stages: ProcessingStageDto[] = activeStages(this.flags).map((stage) => {
      const j = jobs.find((x) => x.stage === stage);
      return {
        stage,
        status: (j?.status as ProcessingStageDto['status']) ?? 'WAITING',
        progress: j ? (j.status === 'COMPLETED' ? 100 : j.progress) : 0,
        attempt: j?.attempt ?? 0,
        maxAttempts: j?.max_attempts ?? this.deps.config.maxAttempts,
        startedAt: j?.started_at?.toISOString() ?? null,
        finishedAt: j?.finished_at?.toISOString() ?? null,
        error: j?.error_code ? { code: j.error_code, message: j.error_message ?? '' } : null,
      };
    });

    const [meta] = await this.sql.query<Record<string, unknown>>(`SELECT * FROM video_metadata WHERE source_video_id = :videoId`, {
      replacements: { videoId },
      type: QueryTypes.SELECT,
    });
    const audio = await this.sql.query<Record<string, unknown>>(
      `SELECT * FROM media_artifacts WHERE source_video_id = :videoId AND kind = 'AUDIO' AND run = :run ORDER BY chunk_index`,
      { replacements: { videoId, run: video.processing_run }, type: QueryTypes.SELECT },
    );
    const events = await this.sql.query<Record<string, unknown>>(
      `SELECT id, stage, type, message, created_at FROM processing_events WHERE source_video_id = :videoId ORDER BY id DESC LIMIT 30`,
      { replacements: { videoId }, type: QueryTypes.SELECT },
    );

    return {
      videoId,
      status: video.processing_status,
      progress: video.processing_status === 'READY' ? 100 : overallProgress(stages.map((s) => ({ stage: s.stage, status: s.status, progress: s.progress })), this.flags),
      run: video.processing_run,
      error: toError(video),
      stages,
      metadata: meta ? toMetadata(meta) : null,
      audio: audio.map(toAudio),
      transcript: await this.deps.transcripts.summary(ctx.workspaceId, videoId),
      scenes: await this.deps.scenes.summary(ctx.workspaceId, videoId),
      highlights: await this.deps.highlights.summary(ctx.workspaceId, videoId),
      events: events.reverse().map(toEvent),
    };
  }

  // ---- reconciliation (spec section 15) -----------------------------------------------

  /**
   * Repairs what a crash can leave behind: jobs whose worker stopped heartbeating are retried (or failed once
   * attempts run out), and jobs waiting for a worker whose queue message may have been lost are re-published.
   * Re-publishing is safe because starting a job is an atomic claim.
   */
  async reconcileOnce(): Promise<{ stalled: number; republished: number }> {
    const { config } = this.deps;
    const stalledJobs = await this.sql.query<JobRow>(
      `SELECT * FROM processing_jobs
        WHERE status = 'PROCESSING' AND heartbeat_at < now() - (:stall || ' seconds')::interval
        ORDER BY heartbeat_at LIMIT 50`,
      { replacements: { stall: String(config.stallSeconds) }, type: QueryTypes.SELECT },
    );
    let stalled = 0;
    for (const job of stalledJobs) {
      await this.applyFailure(job, {
        code: 'WORKER_STALLED',
        message: 'The worker stopped responding.',
        retryable: true,
      });
      stalled++;
    }

    let republished = 0;
    const waiting = await this.sql.query<JobRow>(
      `SELECT * FROM processing_jobs
        WHERE status IN ('QUEUED','RETRYING') AND updated_at < now() - interval '30 minutes'
        ORDER BY updated_at LIMIT 50`,
      { type: QueryTypes.SELECT },
    );
    for (const job of waiting) {
      await this.sql.transaction(async (tx) => {
        const rows = await this.sql.query<{ id: string }>(
          `UPDATE processing_jobs SET updated_at = now() WHERE id = :id AND status IN ('QUEUED','RETRYING') RETURNING id`,
          { replacements: { id: job.id }, type: QueryTypes.SELECT, transaction: tx },
        );
        if (rows.length) {
          await this.publishJob(job.id, job.stage, { workspaceId: job.workspace_id, videoId: job.source_video_id }, tx);
          republished++;
        }
      });
    }
    if (stalled || republished) this.logger.warn({ stalled, republished }, 'processing reconciled');
    return { stalled, republished };
  }

  startReconciler(intervalMs: number): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.reconciling) return;
      this.reconciling = true;
      try {
        await this.reconcileOnce();
      } catch (err) {
        this.logger.error({ err }, 'reconcile failed');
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

  // ---- lookups --------------------------------------------------------------------

  private async findJob(jobId: string): Promise<JobRow | null> {
    const [row] = await this.sql.query<JobRow>(`SELECT * FROM processing_jobs WHERE id = :jobId`, { replacements: { jobId }, type: QueryTypes.SELECT });
    return row ?? null;
  }

  private async findVideo(videoId: string): Promise<VideoRow | null> {
    const [row] = await this.sql.query<VideoRow>(`SELECT * FROM source_videos WHERE id = :videoId`, { replacements: { videoId }, type: QueryTypes.SELECT });
    return row ?? null;
  }

  private async requireVideo(workspaceId: string, videoId: string): Promise<VideoRow> {
    const [row] = await this.sql.query<VideoRow>(`SELECT * FROM source_videos WHERE id = :videoId AND workspace_id = :workspaceId`, {
      replacements: { videoId, workspaceId },
      type: QueryTypes.SELECT,
    });
    if (!row) throw new NotFoundError('Video not found');
    return row;
  }
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function toMetadata(r: Record<string, unknown>): VideoMetadataDto {
  return {
    durationSeconds: Number(r.duration_seconds),
    container: String(r.container),
    width: num(r.width),
    height: num(r.height),
    frameRate: num(r.frame_rate),
    bitrate: num(r.bitrate),
    rotation: Number(r.rotation),
    videoCodec: (r.video_codec as string | null) ?? null,
    audioCodec: (r.audio_codec as string | null) ?? null,
    audioChannels: num(r.audio_channels),
    audioSampleRate: num(r.audio_sample_rate),
    hasAudio: Boolean(r.has_audio),
    sizeBytes: Number(r.size_bytes),
  };
}

function toAudio(r: Record<string, unknown>): AudioArtifactDto {
  return {
    index: Number(r.chunk_index),
    startSeconds: Number(r.start_seconds),
    durationSeconds: Number(r.duration_seconds),
    ownedStartSeconds: Number(r.owned_start_seconds),
    ownedEndSeconds: Number(r.owned_end_seconds),
    sizeBytes: Number(r.size_bytes),
    format: String(r.format),
    sampleRate: Number(r.sample_rate),
    channels: Number(r.channels),
  };
}

function toEvent(r: Record<string, unknown>): ProcessingEventDto {
  return {
    id: String(r.id),
    stage: (r.stage as PipelineStage | null) ?? null,
    type: String(r.type),
    message: String(r.message),
    createdAt: (r.created_at as Date).toISOString(),
  };
}

function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}
