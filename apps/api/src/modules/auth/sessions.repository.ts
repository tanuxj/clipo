import { Op, QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { Session } from '../../database/models';

export interface SessionRecord {
  id: string;
  userId: string;
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

const toRecord = (s: Session): SessionRecord => ({
  id: s.id,
  userId: s.userId,
  familyId: s.familyId,
  expiresAt: s.expiresAt,
  revokedAt: s.revokedAt,
});

export class SessionsRepository {
  constructor(
    private readonly model: typeof Session,
    private readonly sequelize: Sequelize,
  ) {}

  async create(
    input: {
      userId: string;
      familyId: string;
      refreshTokenHash: string;
      userAgent: string | null;
      ip: string | null;
      expiresAt: Date;
    },
    transaction?: Transaction,
  ): Promise<SessionRecord> {
    const row = await this.model.create({ ...input }, { transaction });
    return toRecord(row);
  }

  /** Row-locks the session so concurrent refreshes of one token serialize. */
  async findByHashForUpdate(hash: string, transaction: Transaction): Promise<SessionRecord | null> {
    const row = await this.model.findOne({
      where: { refreshTokenHash: hash },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    return row ? toRecord(row) : null;
  }

  async revoke(id: string, transaction?: Transaction): Promise<void> {
    await this.model.update(
      { revokedAt: new Date() },
      { where: { id, revokedAt: null }, transaction },
    );
  }

  async revokeFamily(familyId: string, transaction?: Transaction): Promise<void> {
    await this.model.update(
      { revokedAt: new Date() },
      { where: { familyId, revokedAt: null }, transaction },
    );
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.model.update({ revokedAt: new Date() }, { where: { userId, revokedAt: null } });
  }

  /** One indexed query per authenticated request: session live AND user still active. */
  async isActive(sessionId: string, userId: string): Promise<boolean> {
    const rows = await this.sequelize.query<{ ok: number }>(
      `SELECT 1 AS ok
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.id = :sessionId AND s.user_id = :userId
          AND s.revoked_at IS NULL AND s.expires_at > now()
          AND u.status = 'ACTIVE'
        LIMIT 1`,
      { replacements: { sessionId, userId }, type: QueryTypes.SELECT },
    );
    return rows.length > 0;
  }

  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    return this.model.destroy({ where: { expiresAt: { [Op.lt]: cutoff } } });
  }
}
