import {
  DataTypes,
  Model,
  type CreationOptional,
  type ForeignKey,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { WORKSPACE_ROLES, type WorkspaceRole } from '@clipo/shared-types';
import type { User } from './user.model';
import type { Workspace } from './workspace.model';

export class WorkspaceMember extends Model<
  InferAttributes<WorkspaceMember>,
  InferCreationAttributes<WorkspaceMember>
> {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<Workspace['id']>;
  declare userId: ForeignKey<User['id']>;
  declare role: WorkspaceRole;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export function initWorkspaceMember(sequelize: Sequelize): typeof WorkspaceMember {
  WorkspaceMember.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false },
      userId: { type: DataTypes.UUID, allowNull: false },
      role: {
        type: DataTypes.STRING(16),
        allowNull: false,
        validate: { isIn: [[...WORKSPACE_ROLES]] },
      },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'workspace_members', modelName: 'WorkspaceMember' },
  );
  return WorkspaceMember;
}
