import {
  DataTypes,
  Model,
  type CreationOptional,
  type ForeignKey,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import type { VideoStatus } from '@clipo/shared-types';

export class SourceVideo extends Model<InferAttributes<SourceVideo>, InferCreationAttributes<SourceVideo>> {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<string>;
  declare projectId: ForeignKey<string>;
  declare uploadedBy: ForeignKey<string> | null;
  declare fileName: string;
  declare contentType: string;
  /** BIGINT comes back from pg as a string; the repository converts it. */
  declare sizeBytes: number | string;
  declare storageKey: string;
  declare status: CreationOptional<VideoStatus>;
  declare errorMessage: CreationOptional<string | null>;
  declare uploadedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export function initSourceVideo(sequelize: Sequelize): typeof SourceVideo {
  SourceVideo.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false },
      projectId: { type: DataTypes.UUID, allowNull: false },
      uploadedBy: { type: DataTypes.UUID, allowNull: true },
      fileName: { type: DataTypes.STRING(255), allowNull: false },
      contentType: { type: DataTypes.STRING(100), allowNull: false },
      sizeBytes: { type: DataTypes.BIGINT, allowNull: false },
      storageKey: { type: DataTypes.STRING(512), allowNull: false, unique: true },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'UPLOADING' },
      errorMessage: { type: DataTypes.TEXT, allowNull: true },
      uploadedAt: { type: DataTypes.DATE, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'source_videos', modelName: 'SourceVideo' },
  );
  return SourceVideo;
}
