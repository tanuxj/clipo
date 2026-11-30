import {
  DataTypes,
  Model,
  type CreationOptional,
  type ForeignKey,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import type { UploadMode, UploadStatus } from '@clipo/shared-types';

export class VideoUpload extends Model<InferAttributes<VideoUpload>, InferCreationAttributes<VideoUpload>> {
  declare id: CreationOptional<string>;
  declare sourceVideoId: ForeignKey<string>;
  declare workspaceId: ForeignKey<string>;
  declare mode: UploadMode;
  declare storageUploadId: string | null;
  declare partSize: number | null;
  declare partCount: number | null;
  declare status: CreationOptional<UploadStatus>;
  declare expiresAt: Date;
  declare completedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export function initVideoUpload(sequelize: Sequelize): typeof VideoUpload {
  VideoUpload.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      sourceVideoId: { type: DataTypes.UUID, allowNull: false, unique: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false },
      mode: { type: DataTypes.STRING(16), allowNull: false },
      storageUploadId: { type: DataTypes.STRING(512), allowNull: true },
      partSize: { type: DataTypes.INTEGER, allowNull: true },
      partCount: { type: DataTypes.INTEGER, allowNull: true },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'INITIATED' },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
      completedAt: { type: DataTypes.DATE, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'video_uploads', modelName: 'VideoUpload' },
  );
  return VideoUpload;
}
