import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { z } from 'zod';
import type { FaceBoxDto, FrameAnalysisDto, FrameDto, SceneDto, ScenesDto, ScenesSummaryDto } from '@clipo/shared-types';
import { NotFoundError } from '../../common/errors';
import { frameKey } from '../../integrations/storage/storage.keys';
import type { StorageProvider } from '../../integrations/storage/storage.types';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import { frameAnalysisSchema, selectFramesForAnalysis, type FrameInput } from './scenes.logic';

export interface ScenesConfig {
  /** Upper bound on stored frames per video. */
  maxFrames: number;
  /** Extra frames inside scenes longer than this. */
  sampleEverySeconds: number;
  /** PySceneDetect ContentDetector threshold; higher = fewer cuts. */
  detectThreshold: number;
  minSceneSeconds: number;
  frameMaxWidth: number;
  /** At most this many frames go to a vision model. */
  visualMaxFrames: number;
  workerUrlTtlSeconds: number;
  thumbnailTtlSeconds: number;
}

export const scenesQuery = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** One analysed (or failed) frame, as the visual worker submits it. */
export const analysisBodySchema = z.object({
  workerId: z.string().min(1).max(128),
  attempt: z.number().int().min(1),
  provider: z.string().min(1).max(32),
  model: z.string().min(1).max(64),
  analysis: z.unknown().nullable(),
  error: z.string().max(400).optional(),
});

export const frameUrlsBodySchema = z.object({
  workerId: z.string().min(1).max(128),
  attempt: z.number().int().min(1),
  count: z.number().int().min(1).max(500),
});

export interface JobRef {
  workspaceId: string;
  videoId: string;
  projectId: string;
  run: number;
}

interface FrameRow {
  id: string;
  scene_id: string;
  idx: number;
  kind: 'SCENE_KEY' | 'SAMPLE';
  timestamp_seconds: string;
  storage_key: string;
  width: number;
  height: number;
  sharpness: string;
  brightness: string;
  faces: FaceBoxDto[];
  selected: boolean;
  analysis: FrameAnalysisDto | null;
  analysis_error: string | null;
}

export class InvalidAnalysisError extends Error {}

export class ScenesService {
  constructor(
    private readonly sequelize: Sequelize,
    private readonly storage: StorageProvider,
    private readonly config: ScenesConfig,
  ) {}

  // ---- what workers are told -----------------------------------------------------------

  /** Parameters for scene detection. The API decides them; the worker obeys. */
  detectionParams() {
    const c = this.config;
    return {
      threshold: c.detectThreshold,
      minSceneSeconds: c.minSceneSeconds,
      maxFrames: c.maxFrames,
      sampleEverySeconds: c.sampleEverySeconds,
      frameMaxWidth: c.frameMaxWidth,
    };
  }

  /** Signed upload URLs for frames 0..count-1 of this run, issued after the worker knows how many it has. */
  async frameUploadUrls(ref: JobRef, count: number): Promise<{ index: number; uploadUrl: string }[]> {
    if (count > this.config.maxFrames) throw new InvalidAnalysisError(`at most ${this.config.maxFrames} frames`);
    return Promise.all(
      Array.from({ length: count }, async (_, index) => ({
        index,
        uploadUrl: await this.storage.getWorkerUrl('PUT', frameKey(ref.workspaceId, ref.projectId, ref.videoId, ref.run, index), {
          expiresInSeconds: this.config.workerUrlTtlSeconds,
          contentType: 'image/jpeg',
        }),
      })),
    );
  }

  /** Confirms every frame object exists with the size the worker reported, before anything is recorded. */
  async verifyFramesStored(ref: JobRef, frames: FrameInput[]): Promise<{ index: number } | null> {
    const BATCH = 8;
    for (let i = 0; i < frames.length; i += BATCH) {
      const slice = frames.slice(i, i + BATCH);
      const metas = await Promise.all(
        slice.map((f) => this.storage.getObjectMetadata(frameKey(ref.workspaceId, ref.projectId, ref.videoId, ref.run, f.index))),
      );
      for (const [n, meta] of metas.entries()) {
        if (!meta || meta.size !== slice[n]!.sizeBytes) return { index: slice[n]!.index };
      }
    }
    return null;
  }

  /** Replaces the video's scenes and frames with this run's result, inside the caller's transaction. */
  async persist(
    tx: Transaction,
    ref: JobRef,
    result: { scenes: { start: number; end: number }[]; frames: FrameInput[] },
    visualAnalysis: boolean,
    durationSeconds: number,
  ): Promise<{ sceneCount: number; frameCount: number; selected: number }> {
    await this.sequelize.query(`DELETE FROM scenes WHERE source_video_id = :videoId`, { replacements: { videoId: ref.videoId }, transaction: tx });

    const sceneIds = new Map<number, string>();
    const BATCH = 200;
    for (let i = 0; i < result.scenes.length; i += BATCH) {
      const slice = result.scenes.slice(i, i + BATCH);
      const values = slice.map((_, n) => `(:w, :v, :run, :i${n}, :s${n}, :e${n})`).join(', ');
      const replacements: Record<string, unknown> = { w: ref.workspaceId, v: ref.videoId, run: ref.run };
      slice.forEach((s, n) => {
        replacements[`i${n}`] = i + n;
        replacements[`s${n}`] = s.start;
        replacements[`e${n}`] = s.end;
      });
      const rows = await this.sequelize.query<{ id: string; idx: number }>(
        `INSERT INTO scenes (workspace_id, source_video_id, run, idx, start_seconds, end_seconds) VALUES ${values} RETURNING id, idx`,
        { replacements, type: QueryTypes.SELECT, transaction: tx },
      );
      for (const r of rows) sceneIds.set(r.idx, r.id);
    }

    const chosen = new Set(
      visualAnalysis
        ? selectFramesForAnalysis(
            result.frames.map((f) => ({ index: f.index, timestamp: f.timestamp, kind: f.kind, sharpness: f.sharpness, brightness: f.brightness, faces: f.faces.length })),
            this.config.visualMaxFrames,
            durationSeconds,
          )
        : [],
    );

    for (let i = 0; i < result.frames.length; i += BATCH) {
      const slice = result.frames.slice(i, i + BATCH);
      const values = slice
        .map((_, n) => `(:w, :v, :sc${n}, :run, :i${n}, :k${n}, :t${n}, :key${n}, :wd${n}, :ht${n}, :sz${n}, :sh${n}, :br${n}, :fc${n}::jsonb, :se${n})`)
        .join(', ');
      const replacements: Record<string, unknown> = { w: ref.workspaceId, v: ref.videoId, run: ref.run };
      slice.forEach((f, n) => {
        replacements[`sc${n}`] = sceneIds.get(f.sceneIndex);
        replacements[`i${n}`] = f.index;
        replacements[`k${n}`] = f.kind;
        replacements[`t${n}`] = f.timestamp;
        replacements[`key${n}`] = frameKey(ref.workspaceId, ref.projectId, ref.videoId, ref.run, f.index);
        replacements[`wd${n}`] = f.width;
        replacements[`ht${n}`] = f.height;
        replacements[`sz${n}`] = f.sizeBytes;
        replacements[`sh${n}`] = f.sharpness;
        replacements[`br${n}`] = f.brightness;
        replacements[`fc${n}`] = JSON.stringify(f.faces);
        replacements[`se${n}`] = chosen.has(f.index);
      });
      await this.sequelize.query(
        `INSERT INTO video_frames (workspace_id, source_video_id, scene_id, run, idx, kind, timestamp_seconds, storage_key, width, height,
                                   size_bytes, sharpness, brightness, faces, selected)
         VALUES ${values}`,
        { replacements, transaction: tx },
      );
    }
    return { sceneCount: result.scenes.length, frameCount: result.frames.length, selected: chosen.size };
  }

  // ---- visual analysis ---------------------------------------------------------------------

  /** The frames to analyse, each with a download URL unless already done (analysed, or failed for good). */
  async visualInput(ref: JobRef) {
    const rows = await this.sequelize.query<FrameRow>(
      `SELECT id, idx, timestamp_seconds, storage_key, analysis IS NOT NULL OR analysis_error IS NOT NULL AS done
         FROM video_frames WHERE source_video_id = :videoId AND run = :run AND selected ORDER BY idx`,
      { replacements: { videoId: ref.videoId, run: ref.run }, type: QueryTypes.SELECT },
    );
    return Promise.all(
      (rows as unknown as { id: string; idx: number; timestamp_seconds: string; storage_key: string; done: boolean }[]).map(async (r) => ({
        id: r.id,
        index: r.idx,
        timestampSeconds: Number(r.timestamp_seconds),
        done: r.done,
        downloadUrl: r.done ? null : await this.storage.getWorkerUrl('GET', r.storage_key, { expiresInSeconds: this.config.workerUrlTtlSeconds }),
      })),
    );
  }

  /** Stores one frame's analysis (validated) or its failure. Returns false if the frame is not one of this run's selected frames. */
  async saveAnalysis(ref: JobRef, frameId: string, body: z.infer<typeof analysisBodySchema>): Promise<boolean> {
    let analysis: FrameAnalysisDto | null = null;
    let error: string | null = null;
    if (body.analysis === null) {
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      error = (body.error ?? 'The vision model returned nothing usable.').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) || 'No analysis';
    } else {
      const parsed = frameAnalysisSchema.safeParse(body.analysis);
      if (!parsed.success) throw new InvalidAnalysisError('the analysis does not match the expected structure');
      analysis = parsed.data;
    }
    const rows = await this.sequelize.query<{ id: string }>(
      `UPDATE video_frames
          SET analysis = :analysis::jsonb, analysis_error = :error, analysis_provider = :provider, analysis_model = :model, analyzed_at = now()
        WHERE id = :frameId AND source_video_id = :videoId AND run = :run AND selected AND workspace_id = :workspaceId
        RETURNING id`,
      {
        replacements: {
          analysis: analysis ? JSON.stringify(analysis) : null,
          error,
          provider: body.provider,
          model: body.model,
          frameId,
          videoId: ref.videoId,
          run: ref.run,
          workspaceId: ref.workspaceId,
        },
        type: QueryTypes.SELECT,
      },
    );
    return rows.length > 0;
  }

  /** How many selected frames still have neither an analysis nor a recorded failure. */
  async pendingAnalysis(ref: JobRef): Promise<number> {
    const [row] = await this.sequelize.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM video_frames
        WHERE source_video_id = :videoId AND run = :run AND selected AND analysis IS NULL AND analysis_error IS NULL`,
      { replacements: { videoId: ref.videoId, run: ref.run }, type: QueryTypes.SELECT },
    );
    return row?.n ?? 0;
  }

  // ---- reads -----------------------------------------------------------------------------

  async summary(workspaceId: string, videoId: string): Promise<ScenesSummaryDto | null> {
    const [row] = await this.sequelize.query<{
      scenes: number;
      frames: number;
      faces: number;
      selected: number;
      analyzed: number;
      provider: string | null;
      model: string | null;
    }>(
      `SELECT (SELECT count(*)::int FROM scenes WHERE source_video_id = :videoId AND workspace_id = :workspaceId) AS scenes,
              count(*)::int AS frames,
              count(*) FILTER (WHERE jsonb_array_length(faces) > 0)::int AS faces,
              count(*) FILTER (WHERE selected)::int AS selected,
              count(*) FILTER (WHERE analysis IS NOT NULL)::int AS analyzed,
              max(analysis_provider) AS provider, max(analysis_model) AS model
         FROM video_frames WHERE source_video_id = :videoId AND workspace_id = :workspaceId`,
      { replacements: { videoId, workspaceId }, type: QueryTypes.SELECT },
    );
    if (!row || row.scenes === 0) return null;
    return {
      sceneCount: row.scenes,
      frameCount: row.frames,
      framesWithFaces: row.faces,
      selectedCount: row.selected,
      analyzedCount: row.analyzed,
      analysisProvider: row.provider,
      analysisModel: row.model,
    };
  }

  async list(ctx: WorkspaceContext, videoId: string, offset: number, limit: number): Promise<ScenesDto> {
    const summary = await this.summary(ctx.workspaceId, videoId);
    if (!summary) throw new NotFoundError('This video has no scenes yet');

    const scenes = await this.sequelize.query<{ id: string; idx: number; start_seconds: string; end_seconds: string }>(
      `SELECT id, idx, start_seconds, end_seconds FROM scenes
        WHERE source_video_id = :videoId AND workspace_id = :workspaceId AND idx >= :offset ORDER BY idx LIMIT :limit`,
      { replacements: { videoId, workspaceId: ctx.workspaceId, offset, limit }, type: QueryTypes.SELECT },
    );
    const frames = scenes.length
      ? await this.sequelize.query<FrameRow>(
          `SELECT id, scene_id, idx, kind, timestamp_seconds, storage_key, width, height, sharpness, brightness, faces, selected, analysis, analysis_error
             FROM video_frames WHERE scene_id IN (:sceneIds) ORDER BY idx`,
          { replacements: { sceneIds: scenes.map((s) => s.id) }, type: QueryTypes.SELECT },
        )
      : [];

    const byScene = new Map<string, FrameDto[]>();
    for (const f of frames) {
      const dto: FrameDto = {
        id: f.id,
        index: f.idx,
        kind: f.kind,
        timestamp: Number(f.timestamp_seconds),
        width: f.width,
        height: f.height,
        // Browser-facing signed URL, short-lived: the bucket itself stays private.
        url: await this.storage.getSignedUrl('GET', f.storage_key, { expiresInSeconds: this.config.thumbnailTtlSeconds }),
        faces: f.faces,
        sharpness: Number(f.sharpness),
        brightness: Number(f.brightness),
        selected: f.selected,
        analysis: f.analysis,
        analysisError: f.analysis_error,
      };
      byScene.set(f.scene_id, [...(byScene.get(f.scene_id) ?? []), dto]);
    }
    const out: SceneDto[] = scenes.map((s) => ({
      index: s.idx,
      start: Number(s.start_seconds),
      end: Number(s.end_seconds),
      frames: byScene.get(s.id) ?? [],
    }));
    const end = offset + out.length;
    return { videoId, summary, scenes: out, nextOffset: end < summary.sceneCount ? end : null };
  }
}
