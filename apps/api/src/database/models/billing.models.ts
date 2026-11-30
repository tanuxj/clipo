import {
  DataTypes,
  Model,
  type CreationOptional,
  type ForeignKey,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import type { BillingInterval, ExportQuality, PaymentRecordStatus, SubscriptionStatus } from '@clipo/shared-types';

type Stamps = { createdAt: CreationOptional<Date>; updatedAt: CreationOptional<Date> };
// Sequelize WRITES resolved column names back onto the attribute objects it is given, so these must be
// factories: one shared object would carry another attribute's column name into every model that reuses it.
const idColumn = () => ({ type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true });
const stamps = () => ({ createdAt: DataTypes.DATE, updatedAt: DataTypes.DATE });
const uuid = () => ({ type: DataTypes.UUID, allowNull: false });
const nullableUuid = () => ({ type: DataTypes.UUID, allowNull: true });

export class Plan extends Model<InferAttributes<Plan>, InferCreationAttributes<Plan>> implements Stamps {
  declare id: CreationOptional<string>;
  declare code: string;
  declare name: string;
  declare description: string;
  declare sortOrder: number;
  declare active: boolean;
  declare processingMinutes: number | null;
  declare projectsLimit: number | null;
  declare exportQuality: ExportQuality;
  declare brandKitsLimit: number | null;
  declare teamMembersLimit: number | null;
  declare storageGb: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export class PlanPrice extends Model<InferAttributes<PlanPrice>, InferCreationAttributes<PlanPrice>> implements Stamps {
  declare id: CreationOptional<string>;
  declare planId: ForeignKey<string>;
  declare interval: BillingInterval;
  declare amountMinor: number;
  declare currency: string;
  declare providerProductId: string | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export class Subscription extends Model<InferAttributes<Subscription>, InferCreationAttributes<Subscription>> implements Stamps {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<string>;
  declare planId: ForeignKey<string>;
  declare interval: BillingInterval;
  declare status: SubscriptionStatus;
  declare provider: CreationOptional<string>;
  declare providerSubscriptionId: string;
  declare providerCustomerId: string | null;
  declare customerEmail: string | null;
  declare currentPeriodStart: Date | null;
  declare currentPeriodEnd: Date | null;
  declare cancelAtPeriodEnd: CreationOptional<boolean>;
  declare cancelledAt: Date | null;
  declare lastEventAt: Date;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export class Payment extends Model<InferAttributes<Payment>, InferCreationAttributes<Payment>> implements Stamps {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<string>;
  declare subscriptionId: ForeignKey<string> | null;
  declare provider: CreationOptional<string>;
  declare providerPaymentId: string;
  declare status: PaymentRecordStatus;
  declare amountMinor: number | string;
  declare refundedMinor: CreationOptional<number | string>;
  declare refunds: CreationOptional<Record<string, number>>;
  declare currency: string;
  declare paidAt: Date | null;
  declare lastEventAt: Date;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export type WebhookEventStatus = 'RECEIVED' | 'PROCESSED' | 'IGNORED' | 'FAILED';

export class WebhookEvent extends Model<InferAttributes<WebhookEvent>, InferCreationAttributes<WebhookEvent>> {
  declare id: CreationOptional<string>;
  declare provider: string;
  declare providerEventId: string;
  declare type: string;
  declare payload: object;
  declare status: CreationOptional<WebhookEventStatus>;
  declare attempts: CreationOptional<number>;
  declare error: string | null;
  declare occurredAt: Date;
  declare receivedAt: CreationOptional<Date>;
  declare processedAt: Date | null;
}

export class CheckoutSession extends Model<InferAttributes<CheckoutSession>, InferCreationAttributes<CheckoutSession>> implements Stamps {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<string>;
  declare planPriceId: ForeignKey<string>;
  declare createdBy: ForeignKey<string> | null;
  declare providerSessionId: string;
  declare customerEmail: string;
  declare status: CreationOptional<'CREATED' | 'COMPLETED' | 'EXPIRED'>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export class UsageReservation extends Model<InferAttributes<UsageReservation>, InferCreationAttributes<UsageReservation>> implements Stamps {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<string>;
  declare metric: string;
  declare reservedQuantity: number | string;
  declare settledQuantity: number | string | null;
  declare status: CreationOptional<'ACTIVE' | 'SETTLED' | 'RELEASED'>;
  declare idempotencyKey: string;
  declare periodStart: Date;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export class UsageLedger extends Model<InferAttributes<UsageLedger>, InferCreationAttributes<UsageLedger>> {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<string>;
  declare reservationId: ForeignKey<string> | null;
  declare metric: string;
  declare quantity: number | string;
  declare periodStart: Date;
  declare reason: string;
  declare idempotencyKey: string;
  declare createdAt: CreationOptional<Date>;
}

export class AuditLog extends Model<InferAttributes<AuditLog>, InferCreationAttributes<AuditLog>> {
  declare id: CreationOptional<string>;
  declare workspaceId: ForeignKey<string> | null;
  declare actorId: ForeignKey<string> | null;
  declare action: string;
  declare targetType: string | null;
  declare targetId: string | null;
  declare metadata: CreationOptional<object>;
  declare createdAt: CreationOptional<Date>;
}

export function initBillingModels(sequelize: Sequelize) {
  Plan.init(
    {
      id: idColumn(),
      code: { type: DataTypes.STRING(32), allowNull: false, unique: true },
      name: { type: DataTypes.STRING(64), allowNull: false },
      description: { type: DataTypes.TEXT, allowNull: false },
      sortOrder: { type: DataTypes.INTEGER, allowNull: false },
      active: { type: DataTypes.BOOLEAN, allowNull: false },
      processingMinutes: { type: DataTypes.INTEGER, allowNull: true },
      projectsLimit: { type: DataTypes.INTEGER, allowNull: true },
      exportQuality: { type: DataTypes.STRING(8), allowNull: false },
      brandKitsLimit: { type: DataTypes.INTEGER, allowNull: true },
      teamMembersLimit: { type: DataTypes.INTEGER, allowNull: true },
      storageGb: { type: DataTypes.INTEGER, allowNull: true },
      ...stamps(),
    },
    { sequelize, tableName: 'plans', modelName: 'Plan' },
  );

  PlanPrice.init(
    {
      id: idColumn(),
      planId: uuid(),
      interval: { type: DataTypes.STRING(8), allowNull: false },
      amountMinor: { type: DataTypes.INTEGER, allowNull: false },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      providerProductId: { type: DataTypes.STRING(128), allowNull: true },
      ...stamps(),
    },
    { sequelize, tableName: 'plan_prices', modelName: 'PlanPrice' },
  );

  Subscription.init(
    {
      id: idColumn(),
      workspaceId: uuid(),
      planId: uuid(),
      interval: { type: DataTypes.STRING(8), allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false },
      provider: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'dodo' },
      providerSubscriptionId: { type: DataTypes.STRING(128), allowNull: false, unique: true },
      providerCustomerId: { type: DataTypes.STRING(128), allowNull: true },
      customerEmail: { type: DataTypes.STRING(320), allowNull: true },
      currentPeriodStart: { type: DataTypes.DATE, allowNull: true },
      currentPeriodEnd: { type: DataTypes.DATE, allowNull: true },
      cancelAtPeriodEnd: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      cancelledAt: { type: DataTypes.DATE, allowNull: true },
      lastEventAt: { type: DataTypes.DATE, allowNull: false },
      ...stamps(),
    },
    { sequelize, tableName: 'subscriptions', modelName: 'Subscription' },
  );

  Payment.init(
    {
      id: idColumn(),
      workspaceId: uuid(),
      subscriptionId: nullableUuid(),
      provider: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'dodo' },
      providerPaymentId: { type: DataTypes.STRING(128), allowNull: false, unique: true },
      status: { type: DataTypes.STRING(16), allowNull: false },
      amountMinor: { type: DataTypes.BIGINT, allowNull: false },
      refundedMinor: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      refunds: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      paidAt: { type: DataTypes.DATE, allowNull: true },
      lastEventAt: { type: DataTypes.DATE, allowNull: false },
      ...stamps(),
    },
    { sequelize, tableName: 'payments', modelName: 'Payment' },
  );

  WebhookEvent.init(
    {
      id: idColumn(),
      provider: { type: DataTypes.STRING(16), allowNull: false },
      providerEventId: { type: DataTypes.STRING(255), allowNull: false },
      type: { type: DataTypes.STRING(64), allowNull: false },
      payload: { type: DataTypes.JSONB, allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'RECEIVED' },
      attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      error: { type: DataTypes.TEXT, allowNull: true },
      occurredAt: { type: DataTypes.DATE, allowNull: false },
      receivedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      processedAt: { type: DataTypes.DATE, allowNull: true },
    },
    { sequelize, tableName: 'webhook_events', modelName: 'WebhookEvent', timestamps: false },
  );

  CheckoutSession.init(
    {
      id: idColumn(),
      workspaceId: uuid(),
      planPriceId: uuid(),
      createdBy: nullableUuid(),
      providerSessionId: { type: DataTypes.STRING(128), allowNull: false, unique: true },
      customerEmail: { type: DataTypes.STRING(320), allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'CREATED' },
      ...stamps(),
    },
    { sequelize, tableName: 'checkout_sessions', modelName: 'CheckoutSession' },
  );

  UsageReservation.init(
    {
      id: idColumn(),
      workspaceId: uuid(),
      metric: { type: DataTypes.STRING(32), allowNull: false },
      reservedQuantity: { type: DataTypes.BIGINT, allowNull: false },
      settledQuantity: { type: DataTypes.BIGINT, allowNull: true },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'ACTIVE' },
      idempotencyKey: { type: DataTypes.STRING(200), allowNull: false },
      periodStart: { type: DataTypes.DATE, allowNull: false },
      ...stamps(),
    },
    { sequelize, tableName: 'usage_reservations', modelName: 'UsageReservation' },
  );

  UsageLedger.init(
    {
      id: idColumn(),
      workspaceId: uuid(),
      reservationId: nullableUuid(),
      metric: { type: DataTypes.STRING(32), allowNull: false },
      quantity: { type: DataTypes.BIGINT, allowNull: false },
      periodStart: { type: DataTypes.DATE, allowNull: false },
      reason: { type: DataTypes.STRING(64), allowNull: false },
      idempotencyKey: { type: DataTypes.STRING(200), allowNull: false, unique: true },
      createdAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'usage_ledger', modelName: 'UsageLedger', updatedAt: false },
  );

  AuditLog.init(
    {
      id: idColumn(),
      workspaceId: nullableUuid(),
      actorId: nullableUuid(),
      action: { type: DataTypes.STRING(64), allowNull: false },
      targetType: { type: DataTypes.STRING(32), allowNull: true },
      targetId: { type: DataTypes.STRING(128), allowNull: true },
      metadata: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
      createdAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'audit_logs', modelName: 'AuditLog', updatedAt: false },
  );

  return { Plan, PlanPrice, Subscription, Payment, WebhookEvent, CheckoutSession, UsageReservation, UsageLedger, AuditLog };
}
