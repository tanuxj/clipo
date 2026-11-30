import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { QueueStage } from '@clipo/shared-types';
import { getLogger } from '../logger/logger';
import { publishToStage } from '../queues/rabbitmq';
import { OutboxEvent } from '../../database/models';

const MAX_ATTEMPTS = 10;
const BATCH_SIZE = 50;

export interface NewOutboxEvent {
  aggregateType: string;
  aggregateId: string;
  topic: QueueStage;
  payload: object;
}

/**
 * Call inside the same transaction as the state change so the event commits (or
 * rolls back) atomically with it. Never publish to RabbitMQ directly from a
 * request handler.
 */
export async function enqueueOutboxEvent(
  event: NewOutboxEvent,
  transaction: Transaction,
): Promise<OutboxEvent> {
  return OutboxEvent.create({ ...event }, { transaction });
}

interface PendingRow {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  topic: QueueStage;
  payload: object;
  attempts: number;
}

/**
 * Relays committed outbox rows to RabbitMQ. Safe to run in several processes:
 * rows are claimed with FOR UPDATE SKIP LOCKED. Delivery is at-least-once;
 * consumers must be idempotent (they get a stable messageId = outbox id).
 */
export class OutboxPublisher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = true;
  private readonly logger = getLogger().child({ component: 'outbox' });

  constructor(
    private readonly sequelize: Sequelize,
    private readonly pollIntervalMs: number,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
    this.logger.info({ pollIntervalMs: this.pollIntervalMs }, 'outbox publisher started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    // Let an in-flight batch finish so we don't abandon claimed rows mid-publish.
    while (this.running) await new Promise((r) => setTimeout(r, 25));
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), delayMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    this.running = true;
    let processed = 0;
    try {
      processed = await this.drainBatch();
    } catch (err) {
      this.logger.error({ err }, 'outbox batch failed');
    } finally {
      this.running = false;
    }
    // Keep draining without delay while there is a backlog.
    this.schedule(processed >= BATCH_SIZE ? 0 : this.pollIntervalMs);
  }

  /** Returns the number of rows handled. Exposed for tests. */
  async drainBatch(): Promise<number> {
    return this.sequelize.transaction(async (transaction) => {
      const rows = await this.sequelize.query<PendingRow>(
        `SELECT id, aggregate_type, aggregate_id, topic, payload, attempts
           FROM outbox_events
          WHERE status = 'PENDING' AND available_at <= now()
          ORDER BY created_at
          LIMIT :limit
            FOR UPDATE SKIP LOCKED`,
        { replacements: { limit: BATCH_SIZE }, type: QueryTypes.SELECT, transaction },
      );

      for (const row of rows) {
        try {
          await publishToStage(row.topic, row.payload, {
            messageId: row.id,
            headers: { aggregateType: row.aggregate_type, aggregateId: row.aggregate_id },
          });
          await this.sequelize.query(
            `UPDATE outbox_events SET status = 'PUBLISHED', published_at = now(), updated_at = now() WHERE id = :id`,
            { replacements: { id: row.id }, transaction },
          );
        } catch (err) {
          const attempts = row.attempts + 1;
          const failed = attempts >= MAX_ATTEMPTS;
          const backoffSeconds = Math.min(2 ** attempts, 300);
          this.logger.warn({ eventId: row.id, attempts, failed, err: (err as Error).message }, 'outbox publish failed');
          await this.sequelize.query(
            `UPDATE outbox_events
                SET attempts = :attempts,
                    status = :status,
                    last_error = :error,
                    available_at = now() + (:backoff || ' seconds')::interval,
                    updated_at = now()
              WHERE id = :id`,
            {
              replacements: {
                id: row.id,
                attempts,
                status: failed ? 'FAILED' : 'PENDING',
                error: String((err as Error).message).slice(0, 1000),
                backoff: String(backoffSeconds),
              },
              transaction,
            },
          );
        }
      }
      return rows.length;
    });
  }
}
