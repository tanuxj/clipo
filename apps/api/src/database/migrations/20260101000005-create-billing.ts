import { DataTypes, type QueryInterface } from 'sequelize';

/**
 * Billing, usage and audit tables.
 *
 * Plan limits and prices below are PLACEHOLDERS for implementation (spec section 9: "example quotas, not
 * final commercial pricing"). They are ordinary rows: change them with SQL or a later migration, no code change.
 * Basic uses the spec's lowest example tier; there is deliberately no free plan.
 */
const PLANS = [
  { code: 'basic', name: 'Basic', sort: 1, minutes: 30, projects: 3, quality: '720p', kits: 1, members: 1, storageGb: 25, month: 1900, year: 19000,
    description: 'For individual creators getting started.' },
  { code: 'pro', name: 'Pro', sort: 2, minutes: 300, projects: 25, quality: '1080p', kits: 5, members: 3, storageGb: 100, month: 4900, year: 49000,
    description: 'For regular publishers and small teams.' },
  { code: 'agency', name: 'Agency', sort: 3, minutes: 1500, projects: null, quality: '4k', kits: 20, members: 10, storageGb: 500, month: 14900, year: 149000,
    description: 'For agencies running several channels.' },
] as const;

export async function up(qi: QueryInterface): Promise<void> {
  const now = qi.sequelize.literal('now()');
  const pk = {
    type: DataTypes.UUID,
    primaryKey: true,
    allowNull: false,
    defaultValue: qi.sequelize.literal('gen_random_uuid()'),
  };
  const stamps = {
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
  };
  const workspaceFk = {
    type: DataTypes.UUID,
    allowNull: false,
    references: { model: 'workspaces', key: 'id' },
    onDelete: 'CASCADE',
  };
  const q = (sql: string) => qi.sequelize.query(sql);

  // ---- plans -------------------------------------------------------------
  await qi.createTable('plans', {
    id: pk,
    code: { type: DataTypes.STRING(32), allowNull: false, unique: true },
    name: { type: DataTypes.STRING(64), allowNull: false },
    description: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
    sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    // NULL = unlimited
    processing_minutes: { type: DataTypes.INTEGER, allowNull: true },
    projects_limit: { type: DataTypes.INTEGER, allowNull: true },
    export_quality: { type: DataTypes.STRING(8), allowNull: false },
    brand_kits_limit: { type: DataTypes.INTEGER, allowNull: true },
    team_members_limit: { type: DataTypes.INTEGER, allowNull: true },
    storage_gb: { type: DataTypes.INTEGER, allowNull: true },
    ...stamps,
  });
  await q(`ALTER TABLE plans ADD CONSTRAINT plans_quality_chk CHECK (export_quality IN ('720p','1080p','4k'))`);

  await qi.createTable('plan_prices', {
    id: pk,
    plan_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'plans', key: 'id' }, onDelete: 'CASCADE' },
    interval: { type: DataTypes.STRING(8), allowNull: false },
    // Integer minor units (cents) plus currency, never floats.
    amount_minor: { type: DataTypes.INTEGER, allowNull: false },
    currency: { type: DataTypes.STRING(3), allowNull: false, defaultValue: 'USD' },
    // Provider product id; NULL until configured. Never hard-coded in code.
    provider_product_id: { type: DataTypes.STRING(128), allowNull: true },
    ...stamps,
  });
  await qi.addIndex('plan_prices', ['plan_id', 'interval'], { unique: true, name: 'plan_prices_plan_interval_uq' });
  await q(`CREATE UNIQUE INDEX plan_prices_product_uq ON plan_prices (provider_product_id) WHERE provider_product_id IS NOT NULL`);
  await q(`ALTER TABLE plan_prices ADD CONSTRAINT plan_prices_interval_chk CHECK (interval IN ('MONTH','YEAR'))`);
  await q(`ALTER TABLE plan_prices ADD CONSTRAINT plan_prices_amount_chk CHECK (amount_minor >= 0)`);

  for (const p of PLANS) {
    await qi.sequelize.query(
      `INSERT INTO plans (code, name, description, sort_order, processing_minutes, projects_limit, export_quality,
                          brand_kits_limit, team_members_limit, storage_gb)
       VALUES (:code, :name, :description, :sort, :minutes, :projects, :quality, :kits, :members, :storageGb)`,
      { replacements: { ...p, projects: p.projects } },
    );
    for (const [interval, amount] of [['MONTH', p.month], ['YEAR', p.year]] as const) {
      await qi.sequelize.query(
        `INSERT INTO plan_prices (plan_id, interval, amount_minor)
         SELECT id, :interval, :amount FROM plans WHERE code = :code`,
        { replacements: { code: p.code, interval, amount } },
      );
    }
  }

  // ---- subscriptions -----------------------------------------------------
  await qi.createTable('subscriptions', {
    id: pk,
    workspace_id: workspaceFk,
    plan_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'plans', key: 'id' }, onDelete: 'RESTRICT' },
    interval: { type: DataTypes.STRING(8), allowNull: false },
    status: { type: DataTypes.STRING(16), allowNull: false },
    provider: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'dodo' },
    provider_subscription_id: { type: DataTypes.STRING(128), allowNull: false, unique: true },
    provider_customer_id: { type: DataTypes.STRING(128), allowNull: true },
    customer_email: { type: DataTypes.STRING(320), allowNull: true },
    current_period_start: { type: DataTypes.DATE, allowNull: true },
    current_period_end: { type: DataTypes.DATE, allowNull: true },
    cancel_at_period_end: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    cancelled_at: { type: DataTypes.DATE, allowNull: true },
    // Provider event time of the newest event applied: older (out-of-order) events are ignored.
    last_event_at: { type: DataTypes.DATE, allowNull: false },
    ...stamps,
  });
  await qi.addIndex('subscriptions', ['workspace_id'], { name: 'subscriptions_workspace_idx' });
  await q(
    `ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_status_chk
     CHECK (status IN ('PENDING','ACTIVE','PAST_DUE','ON_HOLD','PAUSED','CANCELLED','FAILED','EXPIRED'))`,
  );
  // A workspace can hold only one live subscription: prevents paying twice for the same workspace.
  await q(
    `CREATE UNIQUE INDEX subscriptions_one_live_per_workspace_uq ON subscriptions (workspace_id)
      WHERE status IN ('ACTIVE','PAST_DUE','ON_HOLD','PAUSED')`,
  );

  // ---- payments ----------------------------------------------------------
  await qi.createTable('payments', {
    id: pk,
    workspace_id: workspaceFk,
    subscription_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'subscriptions', key: 'id' }, onDelete: 'SET NULL' },
    provider: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'dodo' },
    provider_payment_id: { type: DataTypes.STRING(128), allowNull: false, unique: true },
    status: { type: DataTypes.STRING(16), allowNull: false },
    amount_minor: { type: DataTypes.BIGINT, allowNull: false },
    refunded_minor: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
    // { providerRefundId: amountMinor }: keyed so a repeated refund event can never be counted twice.
    refunds: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    currency: { type: DataTypes.STRING(3), allowNull: false },
    paid_at: { type: DataTypes.DATE, allowNull: true },
    last_event_at: { type: DataTypes.DATE, allowNull: false },
    ...stamps,
  });
  await qi.addIndex('payments', ['workspace_id', 'created_at'], { name: 'payments_workspace_created_idx' });
  await q(
    `ALTER TABLE payments ADD CONSTRAINT payments_status_chk
     CHECK (status IN ('SUCCEEDED','FAILED','PROCESSING','CANCELLED','PENDING'))`,
  );
  await q(`ALTER TABLE payments ADD CONSTRAINT payments_refund_chk CHECK (refunded_minor >= 0)`);

  // ---- webhook events (idempotency + audit trail) --------------------------
  await qi.createTable('webhook_events', {
    id: pk,
    provider: { type: DataTypes.STRING(16), allowNull: false },
    // The provider's unique delivery id (Standard Webhooks `webhook-id`). Redeliveries share it.
    provider_event_id: { type: DataTypes.STRING(255), allowNull: false },
    type: { type: DataTypes.STRING(64), allowNull: false },
    payload: { type: DataTypes.JSONB, allowNull: false },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'RECEIVED' },
    attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    error: { type: DataTypes.TEXT, allowNull: true },
    occurred_at: { type: DataTypes.DATE, allowNull: false },
    received_at: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
    processed_at: { type: DataTypes.DATE, allowNull: true },
  });
  await qi.addIndex('webhook_events', ['provider', 'provider_event_id'], { unique: true, name: 'webhook_events_provider_event_uq' });
  await qi.addIndex('webhook_events', ['status', 'received_at'], { name: 'webhook_events_status_idx' });
  await q(
    `ALTER TABLE webhook_events ADD CONSTRAINT webhook_events_status_chk
     CHECK (status IN ('RECEIVED','PROCESSED','IGNORED','FAILED'))`,
  );

  // ---- checkout sessions ---------------------------------------------------
  await qi.createTable('checkout_sessions', {
    id: pk,
    workspace_id: workspaceFk,
    plan_price_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'plan_prices', key: 'id' }, onDelete: 'RESTRICT' },
    created_by: { type: DataTypes.UUID, allowNull: true, references: { model: 'users', key: 'id' }, onDelete: 'SET NULL' },
    provider_session_id: { type: DataTypes.STRING(128), allowNull: false, unique: true },
    customer_email: { type: DataTypes.STRING(320), allowNull: false },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'CREATED' },
    ...stamps,
  });
  await qi.addIndex('checkout_sessions', ['workspace_id', 'status', 'created_at'], { name: 'checkout_sessions_workspace_idx' });
  await q(`ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_status_chk CHECK (status IN ('CREATED','COMPLETED','EXPIRED'))`);

  // ---- usage ---------------------------------------------------------------
  await qi.createTable('usage_reservations', {
    id: pk,
    workspace_id: workspaceFk,
    metric: { type: DataTypes.STRING(32), allowNull: false },
    // Whole units (seconds for time metrics): integers, so settlement is exact.
    reserved_quantity: { type: DataTypes.BIGINT, allowNull: false },
    settled_quantity: { type: DataTypes.BIGINT, allowNull: true },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'ACTIVE' },
    // What the reservation is for, e.g. a processing job id. Unique per (workspace, key): retries are safe.
    idempotency_key: { type: DataTypes.STRING(200), allowNull: false },
    period_start: { type: DataTypes.DATE, allowNull: false },
    ...stamps,
  });
  await qi.addIndex('usage_reservations', ['workspace_id', 'idempotency_key'], { unique: true, name: 'usage_reservations_key_uq' });
  await qi.addIndex('usage_reservations', ['workspace_id', 'metric', 'status'], { name: 'usage_reservations_active_idx' });
  await q(`ALTER TABLE usage_reservations ADD CONSTRAINT usage_reservations_status_chk CHECK (status IN ('ACTIVE','SETTLED','RELEASED'))`);
  await q(`ALTER TABLE usage_reservations ADD CONSTRAINT usage_reservations_qty_chk CHECK (reserved_quantity > 0)`);

  await qi.createTable('usage_ledger', {
    id: pk,
    workspace_id: workspaceFk,
    reservation_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'usage_reservations', key: 'id' }, onDelete: 'SET NULL' },
    metric: { type: DataTypes.STRING(32), allowNull: false },
    quantity: { type: DataTypes.BIGINT, allowNull: false },
    period_start: { type: DataTypes.DATE, allowNull: false },
    reason: { type: DataTypes.STRING(64), allowNull: false },
    // Append-only; a settlement can be recorded at most once per key.
    idempotency_key: { type: DataTypes.STRING(200), allowNull: false, unique: true },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
  });
  await qi.addIndex('usage_ledger', ['workspace_id', 'metric', 'period_start'], { name: 'usage_ledger_period_idx' });
  await q(`ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_qty_chk CHECK (quantity >= 0)`);

  // ---- audit log -----------------------------------------------------------
  await qi.createTable('audit_logs', {
    id: pk,
    workspace_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'workspaces', key: 'id' }, onDelete: 'SET NULL' },
    actor_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'users', key: 'id' }, onDelete: 'SET NULL' },
    action: { type: DataTypes.STRING(64), allowNull: false },
    target_type: { type: DataTypes.STRING(32), allowNull: true },
    target_id: { type: DataTypes.STRING(128), allowNull: true },
    metadata: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
  });
  await qi.addIndex('audit_logs', ['workspace_id', 'created_at'], { name: 'audit_logs_workspace_created_idx' });
}

export async function down(qi: QueryInterface): Promise<void> {
  for (const table of [
    'audit_logs',
    'usage_ledger',
    'usage_reservations',
    'checkout_sessions',
    'webhook_events',
    'payments',
    'subscriptions',
    'plan_prices',
    'plans',
  ]) {
    await qi.dropTable(table);
  }
}
