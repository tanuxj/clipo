import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { z } from 'zod';
import {
  HIGHLIGHT_STATUSES,
  type HighlightCategory,
  type HighlightDimensionScoreDto,
  type HighlightDto,
  type HighlightsDto,
  type HighlightsSummaryDto,
  type HighlightStatus,
} from '@clipo/shared-types';
import { NotFoundError } from '../../common/errors';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import {
  evaluateProposals,
  explainShortfall,
  planWindows,
  SCORING_VERSION,
  windowResultSchema,
  type HighlightsConfig,
  type Segment,
  type WindowPlan,
} from './highlights.logic';

export const setStatusBody = z.object({ status: z.enum(HIGHLIGHT_STATUSES) });
export const windowBodySchema = windowResultSchema;

/** The largest answer for one window that is stored; anything bigger is not a list of moments. */
const MAX_PROPOSALS_BYTES = 200_000;

export interface JobRef {
  workspaceId: string;
  videoId: string;
  projectId: string;
  run: number;
}

export class InvalidWindowError extends Error {}

interface CandidateRow {
  id: string;
  rank: number;
  start_seconds: string;
  end_seconds: string;
  title: string;
  hook: string;
  summary: string;
  category: HighlightCategory;
  excerpt: string;
  score: string;
  dimensions: HighlightDimensionScoreDto[];
  status: HighlightStatus;
}

const toDto = (r: CandidateRow): HighlightDto => ({
  id: r.id,
  rank: r.rank,
  startSeconds: Number(r.start_seconds),
  endSeconds: Number(r.end_seconds),
  durationSeconds: Math.round((Number(r.end_seconds) - Number(r.start_seconds)) * 1000) / 1000,
  title: r.title,
  hook: r.hook,
  summary: r.summary,
  category: r.category,
  excerpt: r.excerpt,
  score: Number(r.score),
  dimensions: r.dimensions,
  status: r.status,
});

/**
 * Highlight detection (spec section 7, stages 7-9). The worker only asks a language model about windows of the transcript;
 * everything that decides what a highlight IS (real timestamps, real quotes, sentence boundaries, duplicates, scores) is
 * decided here, from the stored transcript, so a model cannot invent a moment, a time or a quote.
 */
export class HighlightsService {
  constructor(
    private readonly sequelize: Sequelize,
    readonly config: HighlightsConfig,
  ) {}

  private async segments(videoId: string): Promise<Segment[]> {
    const rows = await this.sequelize.query<{ idx: number; start_seconds: string; end_seconds: string; text: string }>(
      `SELECT s.idx, s.start_seconds, s.end_seconds, s.text
         FROM transcript_segments s JOIN transcripts t ON t.id = s.transcript_id
        WHERE t.source_video_id = :videoId ORDER BY s.idx`,
      { replacements: { videoId }, type: QueryTypes.SELECT },
    );
    // Segment numbers are positions in this array, so they are contiguous from 0 whatever the stored idx says.
    return rows.map((r, i) => ({ idx: i, start: Number(r.start_seconds), end: Number(r.end_seconds), text: r.text }));
  }

  private async visualContext(videoId: string, run: number) {
    const rows = await this.sequelize.query<{ timestamp_seconds: string; analysis: { contentType: string; subject: string; peopleCount: number; verticalCrop: string } }>(
      `SELECT timestamp_seconds, analysis FROM video_frames
        WHERE source_video_id = :videoId AND run = :run AND analysis IS NOT NULL ORDER BY timestamp_seconds`,
      { replacements: { videoId, run }, type: QueryTypes.SELECT },
    );
    return rows.map((r) => ({
      t: Number(r.timestamp_seconds),
      contentType: r.analysis.contentType,
      subject: r.analysis.subject,
      people: r.analysis.peopleCount,
      verticalCrop: r.analysis.verticalCrop,
    }));
  }

  private async doneWindows(videoId: string, run: number): Promise<Set<number>> {
    const rows = await this.sequelize.query<{ idx: number }>(
      `SELECT idx FROM highlight_windows WHERE source_video_id = :videoId AND run = :run AND error IS NULL`,
      { replacements: { videoId, run }, type: QueryTypes.SELECT },
    );
    return new Set(rows.map((r) => r.idx));
  }

  /** What the worker needs: the windows, with the segments and picture context of each one not yet answered. */
  async input(ref: JobRef) {
    const segments = await this.segments(ref.videoId);
    const windows = planWindows(segments, this.config);
    const visual = await this.visualContext(ref.videoId, ref.run);
    const done = await this.doneWindows(ref.videoId, ref.run);
    return {
      minSeconds: this.config.minSeconds,
      maxSeconds: this.config.maxSeconds,
      maxClips: this.config.maxCandidates,
      hasVisual: visual.length > 0,
      windows: windows.map((w) => ({
        index: w.index,
        startSeconds: w.startSeconds,
        endSeconds: w.endSeconds,
        done: done.has(w.index),
        segments: done.has(w.index) ? [] : segments.slice(w.from, w.to + 1).map((s) => ({ i: s.idx, start: s.start, end: s.end, text: s.text.slice(0, 800) })),
        visual: done.has(w.index) ? [] : visual.filter((v) => v.t >= w.startSeconds && v.t <= w.endSeconds),
      })),
    };
  }

  /** One window's answer, stored at once so a retried job skips it. Returns false when there is no such window. */
  async saveWindow(ref: JobRef, index: number, body: z.infer<typeof windowBodySchema>): Promise<boolean> {
    const planned = planWindows(await this.segments(ref.videoId), this.config);
    if (index < 0 || index >= planned.length) return false;
    const proposals = body.error ? [] : body.proposals;
    if (JSON.stringify(proposals).length > MAX_PROPOSALS_BYTES) throw new InvalidWindowError('the answer is too large');
    await this.sequelize.query(
      `INSERT INTO highlight_windows (workspace_id, source_video_id, run, idx, proposals, error, provider, model)
       VALUES (:workspaceId, :videoId, :run, :index, :proposals::jsonb, :error, :provider, :model)
       ON CONFLICT (source_video_id, run, idx)
       DO UPDATE SET proposals = EXCLUDED.proposals, error = EXCLUDED.error, provider = EXCLUDED.provider, model = EXCLUDED.model, created_at = now()`,
      {
        replacements: {
          workspaceId: ref.workspaceId,
          videoId: ref.videoId,
          run: ref.run,
          index,
          proposals: JSON.stringify(proposals),
          error: body.error ? body.error.slice(0, 400) : null,
          provider: body.provider,
          model: body.model,
        },
      },
    );
    return true;
  }

  /** Windows that have no stored answer at all (an answer that is a recorded failure still counts as an answer). */
  async missingWindows(ref: JobRef): Promise<number> {
    const planned = planWindows(await this.segments(ref.videoId), this.config).length;
    const [row] = await this.sequelize.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM highlight_windows WHERE source_video_id = :videoId AND run = :run AND idx < :planned`,
      { replacements: { videoId: ref.videoId, run: ref.run, planned }, type: QueryTypes.SELECT },
    );
    return planned - (row?.n ?? 0);
  }

  /**
   * Validates, scores and ranks everything the model proposed and replaces this video's candidates, in the caller's transaction.
   * `allFailed` is true when every section errored: the caller treats that as a failed stage, not an empty result.
   */
  async persist(tx: Transaction, ref: JobRef): Promise<{ count: number; allFailed: boolean; sectionCount: number }> {
    const segments = await this.segments(ref.videoId);
    const plan: WindowPlan[] = planWindows(segments, this.config);
    const stored = await this.sequelize.query<{ idx: number; proposals: unknown[]; error: string | null; provider: string; model: string }>(
      `SELECT idx, proposals, error, provider, model FROM highlight_windows WHERE source_video_id = :videoId AND run = :run ORDER BY idx`,
      { replacements: { videoId: ref.videoId, run: ref.run }, type: QueryTypes.SELECT, transaction: tx },
    );
    const byIdx = new Map(stored.map((s) => [s.idx, s]));
    const failed = plan.filter((w) => !byIdx.has(w.index) || byIdx.get(w.index)!.error !== null).length;
    if (plan.length > 0 && failed === plan.length) return { count: 0, allFailed: true, sectionCount: plan.length };

    const hasVisual = (await this.visualContext(ref.videoId, ref.run)).length > 0;
    const evaluation = evaluateProposals(
      segments,
      plan.map((w) => ({ window: w, proposals: byIdx.get(w.index)?.proposals ?? [] })),
      this.config,
      hasVisual,
    );
    const note = explainShortfall({
      count: evaluation.candidates.length,
      segmentCount: segments.length,
      proposed: evaluation.proposed,
      rejected: evaluation.rejected,
      sectionCount: plan.length,
      failedSectionCount: failed,
    });
    const any = stored[0];

    await this.sequelize.query(`DELETE FROM highlight_candidates WHERE source_video_id = :videoId`, { replacements: { videoId: ref.videoId }, transaction: tx });
    await this.sequelize.query(`DELETE FROM highlight_windows WHERE source_video_id = :videoId AND run <> :run`, {
      replacements: { videoId: ref.videoId, run: ref.run },
      transaction: tx,
    });
    for (const [i, c] of evaluation.candidates.entries()) {
      await this.sequelize.query(
        `INSERT INTO highlight_candidates
           (workspace_id, source_video_id, run, rank, start_seconds, end_seconds, title, hook, summary, category, excerpt, score, dimensions)
         VALUES (:workspaceId, :videoId, :run, :rank, :start, :end, :title, :hook, :summary, :category, :excerpt, :score, :dimensions::jsonb)`,
        {
          replacements: {
            workspaceId: ref.workspaceId,
            videoId: ref.videoId,
            run: ref.run,
            rank: i + 1,
            start: c.startSeconds,
            end: c.endSeconds,
            title: c.title,
            hook: c.hook,
            summary: c.summary,
            category: c.category,
            excerpt: c.excerpt,
            score: c.score,
            dimensions: JSON.stringify(c.dimensions),
          },
          transaction: tx,
        },
      );
    }
    await this.sequelize.query(
      `INSERT INTO highlight_results (source_video_id, workspace_id, run, scoring_version, provider, model, section_count, failed_section_count, proposed_count, rejected, note)
       VALUES (:videoId, :workspaceId, :run, :version, :provider, :model, :sections, :failed, :proposed, :rejected::jsonb, :note)
       ON CONFLICT (source_video_id) DO UPDATE SET
         run = EXCLUDED.run, scoring_version = EXCLUDED.scoring_version, provider = EXCLUDED.provider, model = EXCLUDED.model,
         section_count = EXCLUDED.section_count, failed_section_count = EXCLUDED.failed_section_count,
         proposed_count = EXCLUDED.proposed_count, rejected = EXCLUDED.rejected, note = EXCLUDED.note, created_at = now()`,
      {
        replacements: {
          videoId: ref.videoId,
          workspaceId: ref.workspaceId,
          run: ref.run,
          version: SCORING_VERSION,
          provider: any?.provider ?? 'none',
          model: any?.model ?? 'none',
          sections: plan.length,
          failed,
          proposed: evaluation.proposed,
          rejected: JSON.stringify(evaluation.rejected),
          note,
        },
        transaction: tx,
      },
    );
    return { count: evaluation.candidates.length, allFailed: false, sectionCount: plan.length };
  }

  // ---- reads and the one user action -----------------------------------------------------------

  async summary(workspaceId: string, videoId: string): Promise<HighlightsSummaryDto | null> {
    const [row] = await this.sequelize.query<{
      scoring_version: string;
      provider: string;
      model: string;
      section_count: number;
      failed_section_count: number;
      proposed_count: number;
      rejected: Record<string, number>;
      note: string | null;
      candidates: number;
      selected: number;
    }>(
      `SELECT r.scoring_version, r.provider, r.model, r.section_count, r.failed_section_count, r.proposed_count, r.rejected, r.note,
              (SELECT count(*)::int FROM highlight_candidates c WHERE c.source_video_id = r.source_video_id) AS candidates,
              (SELECT count(*)::int FROM highlight_candidates c WHERE c.source_video_id = r.source_video_id AND c.status = 'SELECTED') AS selected
         FROM highlight_results r WHERE r.source_video_id = :videoId AND r.workspace_id = :workspaceId`,
      { replacements: { videoId, workspaceId }, type: QueryTypes.SELECT },
    );
    if (!row) return null;
    return {
      candidateCount: row.candidates,
      selectedCount: row.selected,
      scoringVersion: row.scoring_version,
      model: row.model,
      provider: row.provider,
      sectionCount: row.section_count,
      failedSectionCount: row.failed_section_count,
      proposedCount: row.proposed_count,
      rejected: row.rejected,
      note: row.note,
    };
  }

  async list(ctx: WorkspaceContext, videoId: string): Promise<HighlightsDto> {
    const summary = await this.summary(ctx.workspaceId, videoId);
    if (!summary) throw new NotFoundError('This video has no highlights yet');
    const rows = await this.sequelize.query<CandidateRow>(
      `SELECT id, rank, start_seconds, end_seconds, title, hook, summary, category, excerpt, score, dimensions, status
         FROM highlight_candidates WHERE source_video_id = :videoId AND workspace_id = :workspaceId ORDER BY rank`,
      { replacements: { videoId, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT },
    );
    return { videoId, summary, highlights: rows.map(toDto) };
  }

  /** Select a moment to turn into a clip, or dismiss it. Scoped to the workspace so another workspace's id is simply "not found". */
  async setStatus(ctx: WorkspaceContext, videoId: string, highlightId: string, status: HighlightStatus): Promise<HighlightDto> {
    const rows = await this.sequelize.query<CandidateRow>(
      `UPDATE highlight_candidates SET status = :status, updated_at = now()
        WHERE id = :highlightId AND source_video_id = :videoId AND workspace_id = :workspaceId
        RETURNING id, rank, start_seconds, end_seconds, title, hook, summary, category, excerpt, score, dimensions, status`,
      { replacements: { status, highlightId, videoId, workspaceId: ctx.workspaceId }, type: QueryTypes.SELECT },
    );
    if (!rows[0]) throw new NotFoundError('Highlight not found');
    return toDto(rows[0]);
  }
}
