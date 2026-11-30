import { DataTypes, type QueryInterface } from 'sequelize';

export async function up(qi: QueryInterface): Promise<void> {
  await qi.createTable('outbox_events', {
    id: {
      type: DataTypes.UUID,
      primaryKey: true,
      allowNull: false,
      defaultValue: qi.sequelize.literal('gen_random_uuid()'),
    },
    aggregate_type: { type: DataTypes.STRING(64), allowNull: false },
    aggregate_id: { type: DataTypes.UUID, allowNull: false },
    topic: { type: DataTypes.STRING(64), allowNull: false },
    payload: { type: DataTypes.JSONB, allowNull: false },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'PENDING' },
    attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    available_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
    published_at: { type: DataTypes.DATE, allowNull: true },
    last_error: { type: DataTypes.TEXT, allowNull: true },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
  });
  // Partial index keeps the relay's poll query cheap no matter how large the table grows.
  await qi.sequelize.query(
    `CREATE INDEX outbox_events_pending_idx ON outbox_events (available_at) WHERE status = 'PENDING'`,
  );
  await qi.addIndex('outbox_events', ['aggregate_type', 'aggregate_id'], {
    name: 'outbox_events_aggregate_idx',
  });
  await qi.sequelize.query(
    `ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_status_chk
     CHECK (status IN ('PENDING','PUBLISHED','FAILED'))`,
  );
}

export async function down(qi: QueryInterface): Promise<void> {
  await qi.dropTable('outbox_events');
}
