import type { QueryInterface } from 'sequelize';

/**
 * Highlight detection (spec section 7, stages 7-9).
 *  - highlight_windows: what the model proposed for each stretch of the transcript, saved as each answer arrives so a
 *    retried job never pays for a stretch twice.
 *  - highlight_results: one row per video describing the last detection (model, scoring version, what was dropped and why).
 *  - highlight_candidates: the validated, scored, ranked moments a person reviews and selects.
 * A new run replaces the results and candidates; everything cascades away with the video.
 */
export async function up(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);

  await q(`
    CREATE TABLE highlight_windows (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      run integer NOT NULL,
      idx integer NOT NULL,
      proposals jsonb NOT NULL DEFAULT '[]'::jsonb,
      error text,
      provider varchar(32) NOT NULL,
      model varchar(64) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT highlight_windows_unique UNIQUE (source_video_id, run, idx)
    )`);

  await q(`
    CREATE TABLE highlight_results (
      source_video_id uuid PRIMARY KEY REFERENCES source_videos(id) ON DELETE CASCADE,
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      run integer NOT NULL,
      scoring_version varchar(16) NOT NULL,
      provider varchar(32) NOT NULL,
      model varchar(64) NOT NULL,
      section_count integer NOT NULL,
      failed_section_count integer NOT NULL,
      proposed_count integer NOT NULL,
      rejected jsonb NOT NULL DEFAULT '{}'::jsonb,
      note text,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);

  await q(`
    CREATE TABLE highlight_candidates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      run integer NOT NULL,
      rank integer NOT NULL,
      start_seconds numeric(12,3) NOT NULL,
      end_seconds numeric(12,3) NOT NULL,
      title varchar(100) NOT NULL,
      hook varchar(200) NOT NULL,
      summary varchar(400) NOT NULL,
      category varchar(16) NOT NULL,
      excerpt text NOT NULL,
      score numeric(4,1) NOT NULL,
      dimensions jsonb NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'SUGGESTED',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT highlight_candidates_range_chk CHECK (end_seconds > start_seconds),
      CONSTRAINT highlight_candidates_score_chk CHECK (score >= 0 AND score <= 100),
      CONSTRAINT highlight_candidates_status_chk CHECK (status IN ('SUGGESTED','SELECTED','DISMISSED')),
      CONSTRAINT highlight_candidates_rank_unique UNIQUE (source_video_id, rank)
    )`);
  await q(`CREATE INDEX highlight_candidates_video_idx ON highlight_candidates (source_video_id, rank)`);
}

export async function down(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);
  await q(`DROP TABLE IF EXISTS highlight_candidates`);
  await q(`DROP TABLE IF EXISTS highlight_results`);
  await q(`DROP TABLE IF EXISTS highlight_windows`);
}
