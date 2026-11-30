import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import type { QueueStage } from '@clipo/shared-types';

export const OUTBOX_STATUSES = ['PENDING', 'PUBLISHED', 'FAILED'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

/**
 * Transactional outbox (spec §4): written in the same DB transaction as the
 * state change, then relayed to RabbitMQ by the outbox publisher.
 */
export class OutboxEvent extends Model<
  InferAttributes<OutboxEvent>,
  InferCreationAttributes<OutboxEvent>
> {
  declare id: CreationOptional<string>;
  declare aggregateType: string;
  declare aggregateId: string;
  /** RabbitMQ routing key == target queue stage. */
  declare topic: QueueStage;
  declare payload: object;
  declare status: CreationOptional<OutboxStatus>;
  declare attempts: CreationOptional<number>;
  declare availableAt: CreationOptional<Date>;
  declare publishedAt: CreationOptional<Date | null>;
  declare lastError: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export function initOutboxEvent(sequelize: Sequelize): typeof OutboxEvent {
  OutboxEvent.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      aggregateType: { type: DataTypes.STRING(64), allowNull: false },
      aggregateId: { type: DataTypes.UUID, allowNull: false },
      topic: { type: DataTypes.STRING(64), allowNull: false },
      payload: { type: DataTypes.JSONB, allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'PENDING' },
      attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      availableAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      publishedAt: { type: DataTypes.DATE, allowNull: true },
      lastError: { type: DataTypes.TEXT, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'outbox_events', modelName: 'OutboxEvent' },
  );
  return OutboxEvent;
}
