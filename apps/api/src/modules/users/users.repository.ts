import { UniqueConstraintError, type Transaction } from 'sequelize';
import { ConflictError } from '../../common/errors';
import type { User } from '../../database/models';
import type { UserRecord } from './users.types';

const toRecord = (u: User): UserRecord => ({
  id: u.id,
  email: u.email,
  name: u.name,
  passwordHash: u.passwordHash,
  status: u.status,
  emailVerifiedAt: u.emailVerifiedAt,
  createdAt: u.createdAt,
});

export class UsersRepository {
  constructor(private readonly model: typeof User) {}

  async findByEmail(email: string): Promise<UserRecord | null> {
    const row = await this.model.findOne({ where: { email: email.toLowerCase() } });
    return row ? toRecord(row) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    const row = await this.model.findByPk(id);
    return row ? toRecord(row) : null;
  }

  /** Throws ConflictError if the email is already registered (case-insensitive). */
  async create(
    input: { email: string; passwordHash: string; name: string },
    transaction?: Transaction,
  ): Promise<UserRecord> {
    try {
      const row = await this.model.create(
        { email: input.email.toLowerCase(), passwordHash: input.passwordHash, name: input.name },
        { transaction },
      );
      return toRecord(row);
    } catch (err) {
      if (err instanceof UniqueConstraintError) {
        throw new ConflictError('An account with this email already exists');
      }
      throw err;
    }
  }

  async touchLastLogin(id: string): Promise<void> {
    await this.model.update({ lastLoginAt: new Date() }, { where: { id } });
  }
}
