import type { QueryInterface } from 'sequelize';

/**
 * Processing pipeline state (spec sections 7 and 15): one job per video, stage and run, an append-only
 * event log, the probe result, and the audio artifacts. PostgreSQL is the source of truth; RabbitMQ only
 * carries "go look at job X".
 */
export async function up(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);

  await q(`
    ALTER TABLE source_videos
      ADD COLUMN processing_status varchar(16) NOT NULL DEFAULT 'NOT_STARTED',
      ADD COLUMN processing_run integer NOT NULL DEFAULT 0,
      ADD COLUMN processing_error_code varchar(64),
      ADD COLUMN processing_error text,
      ADD COLUMN processing_error_stage varchar(32),
      ADD COLUMN processing_error_retryable boolean NOT NULL DEFAULT false,
      ADD COLUMN usage_reservation_id uuid,
      ADD CONSTRAINT source_videos_processing_status_chk
        CHECK (processing_status IN ('NOT_STARTED','QUEUED','PROCESSING','READY','FAILED','CANCELLED'))`);
  await q(`CREATE INDEX source_videos_processing_idx ON source_videos (workspace_id, processing_status)`);

  await q(`
    CREATE TABLE processing_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      stage varchar(32) NOT NULL,
      run integer NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'QUEUED',
      attempt integer NOT NULL DEFAULT 0,
      max_attempts integer NOT NULL DEFAULT 3,
      progress smallint NOT NULL DEFAULT 0,
      worker_id varchar(128),
      input jsonb,
      error_code varchar(64),
      error_message text,
      queued_at timestamptz NOT NULL DEFAULT now(),
      started_at timestamptz,
      heartbeat_at timestamptz,
      finished_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT processing_jobs_status_chk
        CHECK (status IN ('PENDING','QUEUED','PROCESSING','RETRYING','COMPLETED','FAILED','CANCELLED')),
      CONSTRAINT processing_jobs_progress_chk CHECK (progress BETWEEN 0 AND 100),
      CONSTRAINT processing_jobs_unique_run UNIQUE (source_video_id, stage, run)
    )`);
  // The reconciler scans only jobs that are in flight.
  await q(`CREATE INDEX processing_jobs_active_idx ON processing_jobs (status, heartbeat_at)
            WHERE status IN ('QUEUED','PROCESSING','RETRYING')`);
  await q(`CREATE INDEX processing_jobs_video_idx ON processing_jobs (source_video_id)`);

  await q(`
    CREATE TABLE processing_events (
      id bigserial PRIMARY KEY,
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      job_id uuid REFERENCES processing_jobs(id) ON DELETE SET NULL,
      run integer NOT NULL DEFAULT 0,
      stage varchar(32),
      type varchar(32) NOT NULL,
      message text NOT NULL,
      data jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
  await q(`CREATE INDEX processing_events_video_idx ON processing_events (source_video_id, id DESC)`);

  await q(`
    CREATE TABLE video_metadata (
      source_video_id uuid PRIMARY KEY REFERENCES source_videos(id) ON DELETE CASCADE,
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      duration_seconds numeric(12,3) NOT NULL,
      container varchar(128) NOT NULL,
      width integer,
      height integer,
      frame_rate numeric(8,3),
      bitrate bigint,
      rotation smallint NOT NULL DEFAULT 0,
      video_codec varchar(64),
      audio_codec varchar(64),
      audio_channels smallint,
      audio_sample_rate integer,
      has_audio boolean NOT NULL,
      size_bytes bigint NOT NULL,
      streams jsonb NOT NULL DEFAULT '[]'::jsonb,
      probed_at timestamptz NOT NULL DEFAULT now()
    )`);

  await q(`
    CREATE TABLE media_artifacts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      job_id uuid REFERENCES processing_jobs(id) ON DELETE SET NULL,
      kind varchar(32) NOT NULL,
      run integer NOT NULL,
      chunk_index integer NOT NULL,
      storage_key varchar(512) NOT NULL UNIQUE,
      start_seconds numeric(12,3) NOT NULL,
      duration_seconds numeric(12,3) NOT NULL,
      size_bytes bigint NOT NULL,
      format varchar(16) NOT NULL,
      sample_rate integer NOT NULL,
      channels smallint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT media_artifacts_kind_chk CHECK (kind IN ('AUDIO')),
      CONSTRAINT media_artifacts_unique_chunk UNIQUE (source_video_id, kind, run, chunk_index)
    )`);
  await q(`CREATE INDEX media_artifacts_video_idx ON media_artifacts (source_video_id, kind, run)`);
}

export async function down(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);
  await q(`DROP TABLE IF EXISTS media_artifacts`);
  await q(`DROP TABLE IF EXISTS video_metadata`);
  await q(`DROP TABLE IF EXISTS processing_events`);
  await q(`DROP TABLE IF EXISTS processing_jobs`);
  await q(`DROP INDEX IF EXISTS source_videos_processing_idx`);
  await q(`ALTER TABLE source_videos
      DROP CONSTRAINT IF EXISTS source_videos_processing_status_chk,
      DROP COLUMN IF EXISTS processing_status, DROP COLUMN IF EXISTS processing_run,
      DROP COLUMN IF EXISTS processing_error_code, DROP COLUMN IF EXISTS processing_error,
      DROP COLUMN IF EXISTS processing_error_stage, DROP COLUMN IF EXISTS processing_error_retryable,
      DROP COLUMN IF EXISTS usage_reservation_id`);
}
