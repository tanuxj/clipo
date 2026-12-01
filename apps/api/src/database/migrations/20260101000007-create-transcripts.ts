import type { QueryInterface } from 'sequelize';

/**
 * Transcription (spec section 7, stage 4).
 *  - media_artifacts learns which part of the video each audio chunk is responsible for (chunks overlap
 *    so a word cut by a boundary is complete in at least one of them).
 *  - transcript_chunks holds each chunk's raw result as it arrives, so a retried job skips chunks that were
 *    already paid for. Rows are removed once merged.
 *  - transcripts / transcript_segments are the merged result. Words live inside their segment as JSONB:
 *    one row per sentence-sized segment instead of tens of thousands of word rows.
 */
export async function up(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);

  await q(`ALTER TABLE media_artifacts
             ADD COLUMN owned_start_seconds numeric(12,3),
             ADD COLUMN owned_end_seconds numeric(12,3)`);
  // Audio extracted before overlap existed owned exactly what it covered.
  await q(`UPDATE media_artifacts SET owned_start_seconds = start_seconds, owned_end_seconds = start_seconds + duration_seconds`);
  await q(`ALTER TABLE media_artifacts
             ALTER COLUMN owned_start_seconds SET NOT NULL,
             ALTER COLUMN owned_end_seconds SET NOT NULL`);

  await q(`
    CREATE TABLE transcript_chunks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL REFERENCES source_videos(id) ON DELETE CASCADE,
      run integer NOT NULL,
      chunk_index integer NOT NULL,
      language_code varchar(16),
      language_probability numeric(5,4),
      audio_duration_seconds numeric(12,3),
      words jsonb NOT NULL,
      provider varchar(32) NOT NULL,
      model varchar(64) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT transcript_chunks_unique UNIQUE (source_video_id, run, chunk_index)
    )`);

  await q(`
    CREATE TABLE transcripts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      source_video_id uuid NOT NULL UNIQUE REFERENCES source_videos(id) ON DELETE CASCADE,
      run integer NOT NULL,
      provider varchar(32) NOT NULL,
      model varchar(64) NOT NULL,
      language_code varchar(16),
      language_probability numeric(5,4),
      word_count integer NOT NULL,
      segment_count integer NOT NULL,
      duration_seconds numeric(12,3) NOT NULL,
      speaker_labels boolean NOT NULL DEFAULT false,
      speaker_count integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);

  await q(`
    CREATE TABLE transcript_segments (
      transcript_id uuid NOT NULL REFERENCES transcripts(id) ON DELETE CASCADE,
      idx integer NOT NULL,
      workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      speaker varchar(64),
      start_seconds numeric(12,3) NOT NULL,
      end_seconds numeric(12,3) NOT NULL,
      text text NOT NULL,
      words jsonb NOT NULL,
      PRIMARY KEY (transcript_id, idx)
    )`);
  // Later stages ask "what was said between t1 and t2".
  await q(`CREATE INDEX transcript_segments_time_idx ON transcript_segments (transcript_id, start_seconds)`);
}

export async function down(qi: QueryInterface): Promise<void> {
  const q = (sql: string) => qi.sequelize.query(sql);
  await q(`DROP TABLE IF EXISTS transcript_segments`);
  await q(`DROP TABLE IF EXISTS transcripts`);
  await q(`DROP TABLE IF EXISTS transcript_chunks`);
  await q(`ALTER TABLE media_artifacts DROP COLUMN IF EXISTS owned_start_seconds, DROP COLUMN IF EXISTS owned_end_seconds`);
}
