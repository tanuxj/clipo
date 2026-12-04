import type { QueryInterface } from 'sequelize';

/**
 * Clip rendering (spec section 7, stages 10-12). The clips row is both the user's clip (range, framing, captions)
 * and the render job for it: status/attempt/heartbeat follow the same rules as processing_jobs. A render writes to a
 * new object key per run and only replaces output_key once the file has been checked and verified in storage, so a
 * failed re-render never destroys a clip that already worked.
 */
export async function up(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);

  await q(`
    CREATE TABLE clips (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      highlight_id uuid REFERENCES highlight_candidates(id) ON DELETE SET NULL,
      created_by uuid REFERENCES users(id) ON DELETE SET NULL,
      title varchar(100) NOT NULL,
      start_seconds numeric(12,3) NOT NULL,
      end_seconds numeric(12,3) NOT NULL,
      aspect varchar(8) NOT NULL,
      fit varchar(8) NOT NULL DEFAULT 'fill',
      center_x numeric(5,4),
      captions jsonb NOT NULL,
      cues jsonb NOT NULL DEFAULT '[]'::jsonb,
      status varchar(16) NOT NULL DEFAULT 'DRAFT',
      render_run integer NOT NULL DEFAULT 0,
      attempt integer NOT NULL DEFAULT 0,
      max_attempts integer NOT NULL DEFAULT 3,
      progress smallint NOT NULL DEFAULT 0,
      worker_id varchar(128),
      render_spec jsonb,
      warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
      error_code varchar(64),
      error_message text,
      output_key varchar(512),
      output_size_bytes bigint,
      output_width integer,
      output_height integer,
      output_duration numeric(12,3),
      queued_at timestamptz,
      started_at timestamptz,
      heartbeat_at timestamptz,
      finished_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT clips_range_chk CHECK (end_seconds > start_seconds),
      CONSTRAINT clips_aspect_chk CHECK (aspect IN ('9:16','1:1','16:9')),
      CONSTRAINT clips_fit_chk CHECK (fit IN ('fill','blur')),
      CONSTRAINT clips_center_chk CHECK (center_x IS NULL OR (center_x >= 0 AND center_x <= 1)),
      CONSTRAINT clips_status_chk CHECK (status IN ('DRAFT','QUEUED','PROCESSING','RETRYING','COMPLETED','FAILED','CANCELLED')),
      CONSTRAINT clips_progress_chk CHECK (progress BETWEEN 0 AND 100)
    )`);
  await q(`CREATE INDEX clips_workspace_idx ON clips (workspace_id, created_at DESC)`);
  await q(`CREATE INDEX clips_video_idx ON clips (source_video_id, created_at DESC)`);
  await q(`CREATE INDEX clips_active_idx ON clips (status, heartbeat_at) WHERE status IN ('QUEUED','PROCESSING','RETRYING')`);
}

export async function down(qi: QueryInterface): Promise<void> {
  await qi.sequelize.query(`DROP TABLE IF EXISTS clips`);
}
