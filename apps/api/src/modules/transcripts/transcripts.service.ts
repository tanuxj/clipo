import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { z } from 'zod';
import type { TranscriptDto, TranscriptSegmentDto, TranscriptSummaryDto, TranscriptWordDto } from '@clipo/shared-types';
import { NotFoundError } from '../../common/errors';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import { EXPORT_FORMATS, formatTranscript, type ExportFormat } from './transcript.format';
import {
  buildSegments,
  dominantLanguage,
  mergeChunks,
  speakerInfo,
  validateChunkWords,
  type ChunkPlan,
  type ChunkResult,
  type ChunkWord,
} from './transcript.logic';

export const MAX_WORDS_PER_CHUNK = 60_000;

/** A chunk of recognised words, exactly as a worker submits it (times relative to that chunk's audio). */
export const chunkBodySchema = z.object({
  workerId: z.string().min(1).max(128),
  attempt: z.number().int().min(1),
  provider: z.string().min(1).max(32),
  model: z.string().min(1).max(64),
  languageCode: z.string().min(1).max(16).nullable(),
  languageProbability: z.number().min(0).max(1).nullable(),
  audioDurationSeconds: z.number().positive().max(24 * 3600),
  words: z
    .array(
      z.object({
        t: z.string(),
        s: z.number(),
        e: z.number(),
        c: z.number().nullable(),
        k: z.literal('e').optional(),
        sp: z.string().max(64).nullable().optional(),
      }),
    )
    .max(MAX_WORDS_PER_CHUNK),
});
export type ChunkBody = z.infer<typeof chunkBodySchema>;

export const transcriptQuery = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export const exportQuery = z.object({ format: z.enum(EXPORT_FORMATS).default('txt') });

interface SummaryRow {
  id: string;
  language_code: string | null;
  language_probability: string | null;
  word_count: number;
  segment_count: number;
  duration_seconds: string;
  speaker_labels: boolean;
  speaker_count: number;
  provider: string;
  model: string;
  created_at: Date;
}

const toSummary = (r: SummaryRow): TranscriptSummaryDto => ({
  language: r.language_code,
  languageProbability: r.language_probability === null ? null : Number(r.language_probability),
  wordCount: r.word_count,
  segmentCount: r.segment_count,
  durationSeconds: Number(r.duration_seconds),
  speakerLabels: r.speaker_labels,
  speakerCount: r.speaker_count,
  provider: r.provider,
  model: r.model,
  createdAt: r.created_at.toISOString(),
});

export class TranscriptsService {
  constructor(private readonly sequelize: Sequelize) {}

  /** Saves one chunk's result. Idempotent: a repeated submission replaces the earlier one. */
  async storeChunk(
    job: { workspaceId: string; videoId: string; run: number },
    plan: ChunkPlan,
    body: ChunkBody,
  ): Promise<void> {
    validateChunkWords(body.words as ChunkWord[], body.audioDurationSeconds);
    await this.sequelize.query(
      `INSERT INTO transcript_chunks (workspace_id, source_video_id, run, chunk_index, language_code, language_probability,
                                      audio_duration_seconds, words, provider, model)
       VALUES (:workspaceId, :videoId, :run, :index, :language, :probability, :duration, :words::jsonb, :provider, :model)
       ON CONFLICT (source_video_id, run, chunk_index) DO UPDATE SET
         language_code = EXCLUDED.language_code, language_probability = EXCLUDED.language_probability,
         audio_duration_seconds = EXCLUDED.audio_duration_seconds, words = EXCLUDED.words,
         provider = EXCLUDED.provider, model = EXCLUDED.model, created_at = now()`,
      {
        replacements: {
          workspaceId: job.workspaceId,
          videoId: job.videoId,
          run: job.run,
          index: plan.index,
          language: body.languageCode,
          probability: body.languageProbability,
          duration: body.audioDurationSeconds,
          words: JSON.stringify(body.words),
          provider: body.provider,
          model: body.model,
        },
      },
    );
  }

  /** Indexes of chunks already transcribed in this run, so a retried job does not pay for them twice. */
  async doneChunks(videoId: string, run: number): Promise<Set<number>> {
    const rows = await this.sequelize.query<{ chunk_index: number }>(
      `SELECT chunk_index FROM transcript_chunks WHERE source_video_id = :videoId AND run = :run`,
      { replacements: { videoId, run }, type: QueryTypes.SELECT },
    );
    return new Set(rows.map((r) => r.chunk_index));
  }

  /**
   * Merges every chunk of the run into the transcript, inside the caller's transaction. Returns the missing
   * chunk indexes (nothing written) if any chunk has not been submitted.
   */
  async finalize(
    tx: Transaction,
    run: { workspaceId: string; videoId: string; run: number; durationSeconds: number },
  ): Promise<{ missing: number[] } | { wordCount: number; segmentCount: number; speakers: number }> {
    const plans = await this.sequelize.query<{
      chunk_index: number;
      start_seconds: string;
      duration_seconds: string;
      owned_start_seconds: string;
      owned_end_seconds: string;
    }>(
      `SELECT chunk_index, start_seconds, duration_seconds, owned_start_seconds, owned_end_seconds
         FROM media_artifacts WHERE source_video_id = :videoId AND kind = 'AUDIO' AND run = :run ORDER BY chunk_index`,
      { replacements: { videoId: run.videoId, run: run.run }, type: QueryTypes.SELECT, transaction: tx },
    );
    const stored = await this.sequelize.query<{
      chunk_index: number;
      language_code: string | null;
      language_probability: string | null;
      audio_duration_seconds: string | null;
      words: ChunkWord[];
      provider: string;
      model: string;
    }>(
      `SELECT chunk_index, language_code, language_probability, audio_duration_seconds, words, provider, model
         FROM transcript_chunks WHERE source_video_id = :videoId AND run = :run ORDER BY chunk_index`,
      { replacements: { videoId: run.videoId, run: run.run }, type: QueryTypes.SELECT, transaction: tx },
    );

    const byIndex = new Map(stored.map((c) => [c.chunk_index, c]));
    const missing = plans.filter((p) => !byIndex.has(p.chunk_index)).map((p) => p.chunk_index);
    if (plans.length === 0 || missing.length) return { missing: plans.length === 0 ? [0] : missing };

    const results: ChunkResult[] = plans.map((p) => ({
      plan: {
        index: p.chunk_index,
        startSeconds: Number(p.start_seconds),
        durationSeconds: Number(p.duration_seconds),
        ownedStartSeconds: Number(p.owned_start_seconds),
        ownedEndSeconds: Number(p.owned_end_seconds),
      },
      words: byIndex.get(p.chunk_index)!.words,
    }));

    const words = mergeChunks(results);
    const speakers = speakerInfo(words, plans.length);
    const segments = buildSegments(words, speakers.label);
    const language = dominantLanguage(
      stored.map((c) => ({
        language: c.language_code,
        probability: c.language_probability === null ? null : Number(c.language_probability),
        audioSeconds: Number(c.audio_duration_seconds ?? 0),
      })),
    );
    const first = stored[0]!;

    // A new run replaces the video's transcript (segments cascade).
    await this.sequelize.query(`DELETE FROM transcripts WHERE source_video_id = :videoId`, {
      replacements: { videoId: run.videoId },
      transaction: tx,
    });
    const [created] = await this.sequelize.query<{ id: string }>(
      `INSERT INTO transcripts (workspace_id, source_video_id, run, provider, model, language_code, language_probability,
                                word_count, segment_count, duration_seconds, speaker_labels, speaker_count)
       VALUES (:workspaceId, :videoId, :run, :provider, :model, :language, :probability, :words, :segments, :duration,
               :labels, :speakers)
       RETURNING id`,
      {
        replacements: {
          workspaceId: run.workspaceId,
          videoId: run.videoId,
          run: run.run,
          provider: first.provider,
          model: first.model,
          language: language.language,
          probability: language.probability,
          words: words.filter((w) => w.k !== 'e').length,
          segments: segments.length,
          duration: run.durationSeconds,
          labels: speakers.reliable,
          speakers: speakers.count,
        },
        type: QueryTypes.SELECT,
        transaction: tx,
      },
    );

    const BATCH = 200;
    for (let i = 0; i < segments.length; i += BATCH) {
      const slice = segments.slice(i, i + BATCH);
      const values = slice.map((_, n) => `(:t, :i${n}, :w, :sp${n}, :s${n}, :e${n}, :x${n}, :j${n}::jsonb)`).join(', ');
      const replacements: Record<string, unknown> = { t: created!.id, w: run.workspaceId };
      slice.forEach((seg, n) => {
        replacements[`i${n}`] = seg.index;
        replacements[`sp${n}`] = seg.speaker;
        replacements[`s${n}`] = seg.start;
        replacements[`e${n}`] = seg.end;
        replacements[`x${n}`] = seg.text;
        replacements[`j${n}`] = JSON.stringify(seg.words);
      });
      await this.sequelize.query(
        `INSERT INTO transcript_segments (transcript_id, idx, workspace_id, speaker, start_seconds, end_seconds, text, words)
         VALUES ${values}`,
        { replacements, transaction: tx },
      );
    }

    await this.sequelize.query(`DELETE FROM transcript_chunks WHERE source_video_id = :videoId`, {
      replacements: { videoId: run.videoId },
      transaction: tx,
    });
    return { wordCount: words.filter((w) => w.k !== 'e').length, segmentCount: segments.length, speakers: speakers.count };
  }

  async summary(workspaceId: string, videoId: string): Promise<TranscriptSummaryDto | null> {
    const [row] = await this.sequelize.query<SummaryRow>(
      `SELECT * FROM transcripts WHERE source_video_id = :videoId AND workspace_id = :workspaceId`,
      { replacements: { videoId, workspaceId }, type: QueryTypes.SELECT },
    );
    return row ? toSummary(row) : null;
  }

  private async segments(transcriptId: string, offset: number, limit: number): Promise<TranscriptSegmentDto[]> {
    const rows = await this.sequelize.query<{
      idx: number;
      speaker: string | null;
      start_seconds: string;
      end_seconds: string;
      text: string;
      words: TranscriptWordDto[];
    }>(
      `SELECT idx, speaker, start_seconds, end_seconds, text, words FROM transcript_segments
        WHERE transcript_id = :transcriptId AND idx >= :offset ORDER BY idx LIMIT :limit`,
      { replacements: { transcriptId, offset, limit }, type: QueryTypes.SELECT },
    );
    return rows.map((r) => ({
      index: r.idx,
      start: Number(r.start_seconds),
      end: Number(r.end_seconds),
      speaker: r.speaker,
      text: r.text,
      words: r.words,
    }));
  }

  private async find(workspaceId: string, videoId: string): Promise<SummaryRow> {
    const [row] = await this.sequelize.query<SummaryRow>(
      `SELECT * FROM transcripts WHERE source_video_id = :videoId AND workspace_id = :workspaceId`,
      { replacements: { videoId, workspaceId }, type: QueryTypes.SELECT },
    );
    if (!row) throw new NotFoundError('This video has no transcript yet');
    return row;
  }

  async get(ctx: WorkspaceContext, videoId: string, offset: number, limit: number): Promise<TranscriptDto> {
    const row = await this.find(ctx.workspaceId, videoId);
    const segments = await this.segments(row.id, offset, limit);
    const end = offset + segments.length;
    return { videoId, summary: toSummary(row), segments, nextOffset: end < row.segment_count ? end : null };
  }

  async export(ctx: WorkspaceContext, videoId: string, format: ExportFormat): Promise<{ body: string; fileName: string }> {
    const row = await this.find(ctx.workspaceId, videoId);
    const all: TranscriptSegmentDto[] = [];
    for (let offset = 0; offset < row.segment_count; ) {
      const page = await this.segments(row.id, offset, 500);
      if (!page.length) break;
      all.push(...page);
      offset += page.length;
    }
    const [video] = await this.sequelize.query<{ file_name: string }>(
      `SELECT file_name FROM source_videos WHERE id = :videoId AND workspace_id = :workspaceId`,
      { replacements: { videoId, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT },
    );
    const base = (video?.file_name ?? 'transcript').replace(/\.[^.]+$/, '').replace(/[^\w.\- ]+/g, '_').slice(0, 100) || 'transcript';
    return { body: formatTranscript(format, all), fileName: `${base}.${format}` };
  }
}
