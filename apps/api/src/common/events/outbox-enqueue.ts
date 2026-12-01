import type { Transaction } from 'sequelize';
import type { QueueStage } from '@clipo/shared-types';
import { OutboxEvent } from '../../database/models';

export interface NewOutboxEvent {
  aggregateType: string;
  aggregateId: string;
  topic: QueueStage;
  payload: object;
}

/**
 * Call inside the same transaction as the state change so the event commits (or
 * rolls back) atomically with it. Never publish to RabbitMQ directly from a
 * request handler. Kept apart from the relay so writing an event never loads the broker client.
 */
export async function enqueueOutboxEvent(event: NewOutboxEvent, transaction: Transaction): Promise<OutboxEvent> {
  return OutboxEvent.create({ ...event }, { transaction });
}
