import { DataTypes, type QueryInterface } from 'sequelize';

export async function up(qi: QueryInterface): Promise<void> {
  const now = qi.sequelize.literal('now()');
  const pk = {
    type: DataTypes.UUID,
    primaryKey: true,
    allowNull: false,
    defaultValue: qi.sequelize.literal('gen_random_uuid()'),
  };
  const timestamps = {
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
  };

  await qi.createTable('projects', {
    id: pk,
    workspace_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'workspaces', key: 'id' },
      onDelete: 'CASCADE',
    },
    name: { type: DataTypes.STRING(120), allowNull: false },
    description: { type: DataTypes.TEXT, allowNull: true },
    created_by: {
      type: DataTypes.UUID,
      allowNull: true,
      references: { model: 'users', key: 'id' },
      onDelete: 'SET NULL',
    },
    ...timestamps,
  });
  await qi.addIndex('projects', ['workspace_id', 'created_at'], { name: 'projects_workspace_created_idx' });

  await qi.createTable('source_videos', {
    id: pk,
    workspace_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'workspaces', key: 'id' },
      onDelete: 'CASCADE',
    },
    project_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'projects', key: 'id' },
      onDelete: 'CASCADE',
    },
    uploaded_by: {
      type: DataTypes.UUID,
      allowNull: true,
      references: { model: 'users', key: 'id' },
      onDelete: 'SET NULL',
    },
    file_name: { type: DataTypes.STRING(255), allowNull: false },
    content_type: { type: DataTypes.STRING(100), allowNull: false },
    // BIGINT: source files can exceed 2 GiB. Declared at init, re-checked against storage on completion.
    size_bytes: { type: DataTypes.BIGINT, allowNull: false },
    // Object key, never a URL: signed URLs expire and are generated on demand.
    storage_key: { type: DataTypes.STRING(512), allowNull: false, unique: true },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'UPLOADING' },
    error_message: { type: DataTypes.TEXT, allowNull: true },
    uploaded_at: { type: DataTypes.DATE, allowNull: true },
    ...timestamps,
  });
  await qi.addIndex('source_videos', ['workspace_id', 'created_at'], { name: 'source_videos_workspace_created_idx' });
  await qi.addIndex('source_videos', ['project_id'], { name: 'source_videos_project_idx' });
  await qi.addIndex('source_videos', ['workspace_id', 'status'], { name: 'source_videos_workspace_status_idx' });
  await qi.sequelize.query(
    `ALTER TABLE source_videos ADD CONSTRAINT source_videos_status_chk
     CHECK (status IN ('UPLOADING','UPLOADED','FAILED','CANCELLED'))`,
  );
  await qi.sequelize.query(`ALTER TABLE source_videos ADD CONSTRAINT source_videos_size_chk CHECK (size_bytes > 0)`);

  await qi.createTable('video_uploads', {
    id: pk,
    source_video_id: {
      type: DataTypes.UUID,
      allowNull: false,
      unique: true,
      references: { model: 'source_videos', key: 'id' },
      onDelete: 'CASCADE',
    },
    workspace_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'workspaces', key: 'id' },
      onDelete: 'CASCADE',
    },
    mode: { type: DataTypes.STRING(16), allowNull: false },
    // Provider multipart UploadId; null for single-PUT uploads.
    storage_upload_id: { type: DataTypes.STRING(512), allowNull: true },
    part_size: { type: DataTypes.INTEGER, allowNull: true },
    part_count: { type: DataTypes.INTEGER, allowNull: true },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'INITIATED' },
    expires_at: { type: DataTypes.DATE, allowNull: false },
    completed_at: { type: DataTypes.DATE, allowNull: true },
    ...timestamps,
  });
  await qi.addIndex('video_uploads', ['workspace_id', 'status'], { name: 'video_uploads_workspace_status_idx' });
  // Cleanup job scans active uploads by expiry.
  await qi.addIndex('video_uploads', ['status', 'expires_at'], { name: 'video_uploads_status_expires_idx' });
  await qi.sequelize.query(
    `ALTER TABLE video_uploads ADD CONSTRAINT video_uploads_status_chk
     CHECK (status IN ('INITIATED','FINALIZING','COMPLETED','ABORTED','FAILED'))`,
  );
  await qi.sequelize.query(
    `ALTER TABLE video_uploads ADD CONSTRAINT video_uploads_mode_chk CHECK (mode IN ('SINGLE','MULTIPART'))`,
  );
}

export async function down(qi: QueryInterface): Promise<void> {
  await qi.dropTable('video_uploads');
  await qi.dropTable('source_videos');
  await qi.dropTable('projects');
}
