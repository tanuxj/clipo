import { DataTypes, type QueryInterface } from 'sequelize';

export async function up(qi: QueryInterface): Promise<void> {
  // gen_random_uuid() is built in on PG13+; pgcrypto keeps older versions working.
  await qi.sequelize.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  const pk = {
    type: DataTypes.UUID,
    primaryKey: true,
    allowNull: false,
    defaultValue: qi.sequelize.literal('gen_random_uuid()'),
  };

  await qi.createTable('users', {
    id: pk,
    email: { type: DataTypes.STRING(320), allowNull: false },
    password_hash: { type: DataTypes.STRING(255), allowNull: false },
    name: { type: DataTypes.STRING(120), allowNull: false },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'ACTIVE' },
    email_verified_at: { type: DataTypes.DATE, allowNull: true },
    last_login_at: { type: DataTypes.DATE, allowNull: true },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
  });
  await qi.sequelize.query('CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email))');
  await qi.sequelize.query(
    `ALTER TABLE users ADD CONSTRAINT users_status_chk CHECK (status IN ('ACTIVE','DISABLED'))`,
  );

  await qi.createTable('workspaces', {
    id: pk,
    name: { type: DataTypes.STRING(120), allowNull: false },
    slug: { type: DataTypes.STRING(80), allowNull: false, unique: true },
    owner_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'users', key: 'id' },
      onDelete: 'RESTRICT',
    },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
  });
  await qi.addIndex('workspaces', ['owner_id'], { name: 'workspaces_owner_id_idx' });

  await qi.createTable('workspace_members', {
    id: pk,
    workspace_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'workspaces', key: 'id' },
      onDelete: 'CASCADE',
    },
    user_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'users', key: 'id' },
      onDelete: 'CASCADE',
    },
    role: { type: DataTypes.STRING(16), allowNull: false },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: qi.sequelize.literal('now()') },
  });
  await qi.addIndex('workspace_members', ['workspace_id', 'user_id'], {
    unique: true,
    name: 'workspace_members_workspace_user_uq',
  });
  await qi.addIndex('workspace_members', ['user_id'], { name: 'workspace_members_user_id_idx' });
  await qi.sequelize.query(
    `ALTER TABLE workspace_members ADD CONSTRAINT workspace_members_role_chk
     CHECK (role IN ('OWNER','ADMIN','EDITOR','VIEWER'))`,
  );
}

export async function down(qi: QueryInterface): Promise<void> {
  await qi.dropTable('workspace_members');
  await qi.dropTable('workspaces');
  await qi.dropTable('users');
}
