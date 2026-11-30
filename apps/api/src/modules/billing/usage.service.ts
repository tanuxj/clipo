import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { AppError, ConflictError, NotFoundError } from '../../common/errors';
import type { EntitlementsService } from './entitlements.service';

export const USAGE_METRICS = {
  /** Source seconds sent through the processing pipeline; limited by the plan's processing minutes. */
  PROCESSING_SECONDS: 'PROCESSING_SECONDS',
} as const;
export type UsageMetric = (typeof USAGE_METRICS)[keyof typeof USAGE_METRICS];

export interface UsageReservationRecord {
  id: string;
  workspaceId: string;
  metric: string;
  reservedQuantity: number;
  settledQuantity: number | null;
  status: 'ACTIVE' | 'SETTLED' | 'RELEASED';
  idempotencyKey: string;
  periodStart: Date;
}

interface ReservationRow {
  id: string;
  workspace_id: string;
  metric: string;
  reserved_quantity: string;
  settled_quantity: string | null;
  status: 'ACTIVE' | 'SETTLED' | 'RELEASED';
  idempotency_key: string;
  period_start: Date;
}

const toRecord = (r: ReservationRow): UsageReservationRecord => ({
  id: r.id,
  workspaceId: r.workspace_id,
  metric: r.metric,
  reservedQuantity: Number(r.reserved_quantity),
  settledQuantity: r.settled_quantity === null ? null : Number(r.settled_quantity),
  status: r.status,
  idempotencyKey: r.idempotency_key,
  periodStart: r.period_start,
});

/**
 * Reserve, then settle or release (spec section 9):
 *   1. reserve the estimate before expensive work starts (fails with 402 if over quota);
 *   2. settle the real amount when the work completes;
 *   3. release the reservation on permanent failure or cancellation.
 * Every step is idempotent, so a retried job can never double-charge or double-release. Quantities are
 * integers (seconds), so totals are exact. Reservations and settlements for one workspace are serialised
 * with an advisory lock, so two jobs cannot both squeeze under the same remaining quota.
 */
export class UsageService {
  constructor(
    private readonly sequelize: Sequelize,
    private readonly entitlements: EntitlementsService,
  ) {}

  private lock(workspaceId: string, tx: Transaction) {
    return this.sequelize.query(`SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))`, {
      replacements: { key: `usage:${workspaceId}` },
      transaction: tx,
    });
  }

  /** Quantity already counted in a billing period: settled ledger entries plus still-active reservations. */
  async totals(workspaceId: string, metric: string, periodStart: Date, tx?: Transaction): Promise<{ used: number; reserved: number }> {
    const [row] = await this.sequelize.query<{ used: string; reserved: string }>(
      `SELECT (SELECT COALESCE(SUM(quantity), 0) FROM usage_ledger
                WHERE workspace_id = :workspaceId AND metric = :metric AND period_start = :periodStart) AS used,
              (SELECT COALESCE(SUM(reserved_quantity), 0) FROM usage_reservations
                WHERE workspace_id = :workspaceId AND metric = :metric AND period_start = :periodStart AND status = 'ACTIVE') AS reserved`,
      { replacements: { workspaceId, metric, periodStart }, type: QueryTypes.SELECT, transaction: tx },
    );
    return { used: Number(row?.used ?? 0), reserved: Number(row?.reserved ?? 0) };
  }

  private limitFor(metric: UsageMetric, plan: { limits: { processingMinutes: number | null } }): number | null {
    switch (metric) {
      case USAGE_METRICS.PROCESSING_SECONDS:
        return plan.limits.processingMinutes === null ? null : plan.limits.processingMinutes * 60;
    }
  }

  async reserve(input: {
    workspaceId: string;
    metric: UsageMetric;
    quantity: number;
    /** Identifies the work (e.g. a job id). Re-reserving with the same key returns the same reservation. */
    idempotencyKey: string;
  }): Promise<UsageReservationRecord> {
    if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0) throw new AppError(400, 'BAD_REQUEST', 'Quantity must be a positive whole number.');
    const { periodStart, plan } = await this.entitlements.assertEntitled(input.workspaceId);

    return this.sequelize.transaction(async (tx) => {
      await this.lock(input.workspaceId, tx);

      const [existing] = await this.sequelize.query<ReservationRow>(
        `SELECT * FROM usage_reservations WHERE workspace_id = :workspaceId AND idempotency_key = :key`,
        { replacements: { workspaceId: input.workspaceId, key: input.idempotencyKey }, type: QueryTypes.SELECT, transaction: tx },
      );
      if (existing) return toRecord(existing);

      const limit = this.limitFor(input.metric, plan);
      const { used, reserved } = await this.totals(input.workspaceId, input.metric, periodStart!, tx);
      if (limit !== null && used + reserved + input.quantity > limit) {
        throw new AppError(402, 'QUOTA_EXCEEDED', `This would exceed the processing time in your ${plan.name} plan for this billing period.`, {
          details: { metric: input.metric, limit, used, reserved, requested: input.quantity },
        });
      }

      const [created] = await this.sequelize.query<ReservationRow>(
        `INSERT INTO usage_reservations (id, workspace_id, metric, reserved_quantity, idempotency_key, period_start, created_at, updated_at)
         VALUES (gen_random_uuid(), :workspaceId, :metric, :quantity, :key, :periodStart, now(), now())
         RETURNING *`,
        {
          replacements: { workspaceId: input.workspaceId, metric: input.metric, quantity: input.quantity, key: input.idempotencyKey, periodStart },
          type: QueryTypes.SELECT,
          transaction: tx,
        },
      );
      return toRecord(created!);
    });
  }

  /**
   * Records what was really used and closes the reservation. Calling it again (a retried job) returns the
   * original outcome without writing a second ledger entry.
   */
  async settle(workspaceId: string, reservationId: string, actualQuantity: number): Promise<UsageReservationRecord> {
    if (!Number.isSafeInteger(actualQuantity) || actualQuantity < 0) throw new AppError(400, 'BAD_REQUEST', 'Quantity must be a whole number, zero or more.');
    return this.sequelize.transaction(async (tx) => {
      await this.lock(workspaceId, tx);
      const reservation = await this.find(workspaceId, reservationId, tx);
      if (reservation.status === 'SETTLED') return reservation;
      if (reservation.status === 'RELEASED') throw new ConflictError('This reservation was already released.');

      await this.sequelize.query(
        `INSERT INTO usage_ledger (id, workspace_id, reservation_id, metric, quantity, period_start, reason, idempotency_key, created_at)
         VALUES (gen_random_uuid(), :workspaceId, :reservationId, :metric, :quantity, :periodStart, 'settlement', :key, now())
         ON CONFLICT (idempotency_key) DO NOTHING`,
        {
          replacements: {
            workspaceId,
            reservationId,
            metric: reservation.metric,
            quantity: actualQuantity,
            periodStart: reservation.periodStart,
            key: `settle:${reservationId}`,
          },
          transaction: tx,
        },
      );
      const [updated] = await this.sequelize.query<ReservationRow>(
        `UPDATE usage_reservations SET status = 'SETTLED', settled_quantity = :quantity, updated_at = now()
          WHERE id = :reservationId RETURNING *`,
        { replacements: { reservationId, quantity: actualQuantity }, type: QueryTypes.SELECT, transaction: tx },
      );
      return toRecord(updated!);
    });
  }

  /** Frees a reservation after permanent failure or cancellation. No-op if already released or settled. */
  async release(workspaceId: string, reservationId: string): Promise<UsageReservationRecord> {
    return this.sequelize.transaction(async (tx) => {
      await this.lock(workspaceId, tx);
      const reservation = await this.find(workspaceId, reservationId, tx);
      if (reservation.status !== 'ACTIVE') return reservation;
      const [updated] = await this.sequelize.query<ReservationRow>(
        `UPDATE usage_reservations SET status = 'RELEASED', updated_at = now() WHERE id = :reservationId RETURNING *`,
        { replacements: { reservationId }, type: QueryTypes.SELECT, transaction: tx },
      );
      return toRecord(updated!);
    });
  }

  private async find(workspaceId: string, reservationId: string, tx: Transaction): Promise<UsageReservationRecord> {
    const [row] = await this.sequelize.query<ReservationRow>(
      `SELECT * FROM usage_reservations WHERE id = :reservationId AND workspace_id = :workspaceId FOR UPDATE`,
      { replacements: { reservationId, workspaceId }, type: QueryTypes.SELECT, transaction: tx },
    );
    if (!row) throw new NotFoundError('Reservation not found');
    return toRecord(row);
  }
}
