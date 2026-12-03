import type { QueryInterface } from 'sequelize';

/**
 * Scene detection, extracted frames and visual analysis (spec section 7, stages 5-6).
 *  - scenes tile the video: contiguous ranges from 0 to the duration.
 *  - video_frames are the JPEGs kept in storage, with their quality and face-candidate metadata and, for the
 *    small subset chosen for analysis, the validated structured result from a vision model.
 * One set per video; a new run replaces it. Both cascade away with the video.
 */
export async function up(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);

  await q(`
    CREATE TABLE scenes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      run integer NOT NULL,
      idx integer NOT NULL,
      start_seconds numeric(12,3) NOT NULL,
      end_seconds numeric(12,3) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT scenes_unique_idx UNIQUE (source_video_id, idx),
      CONSTRAINT scenes_range_chk CHECK (end_seconds > start_seconds)
    )`);

  await q(`
    CREATE TABLE video_frames (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      scene_id uuid NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
      run integer NOT NULL,
      idx integer NOT NULL,
      kind varchar(16) NOT NULL,
      timestamp_seconds numeric(12,3) NOT NULL,
      storage_key varchar(512) NOT NULL UNIQUE,
      width integer NOT NULL,
      height integer NOT NULL,
      size_bytes bigint NOT NULL,
      sharpness numeric(12,3) NOT NULL,
      brightness numeric(6,2) NOT NULL,
      faces jsonb NOT NULL DEFAULT '[]'::jsonb,
      selected boolean NOT NULL DEFAULT false,
      analysis jsonb,
      analysis_error text,
      analysis_provider varchar(32),
      analysis_model varchar(64),
      analyzed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT video_frames_unique_idx UNIQUE (source_video_id, idx),
      CONSTRAINT video_frames_kind_chk CHECK (kind IN ('SCENE_KEY','SAMPLE'))
    )`);
  await q(`CREATE INDEX video_frames_scene_idx ON video_frames (scene_id)`);
  await q(`CREATE INDEX video_frames_selected_idx ON video_frames (source_video_id) WHERE selected`);
}

export async function down(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);
  await q(`DROP TABLE IF EXISTS video_frames`);
  await q(`DROP TABLE IF EXISTS scenes`);
}
