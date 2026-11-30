import type { UserDto } from '@clipo/shared-types';

/** Internal record; includes the password hash and so is never serialized to clients. */
export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  status: 'ACTIVE' | 'DISABLED';
  emailVerifiedAt: Date | null;
  createdAt: Date;
}

export const toUserDto = (u: UserRecord): UserDto => ({
  id: u.id,
  email: u.email,
  name: u.name,
  emailVerified: u.emailVerifiedAt !== null,
  createdAt: u.createdAt.toISOString(),
});
