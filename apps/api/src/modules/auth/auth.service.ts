import { randomUUID } from 'node:crypto';
import type { Sequelize, Transaction } from 'sequelize';
import type { AuthSessionDto } from '@clipo/shared-types';
import { UnauthorizedError } from '../../common/errors';
import type { Env } from '../../config/env';
import type { UsersRepository } from '../users/users.repository';
import { toUserDto } from '../users/users.types';
import type { WorkspacesRepository } from '../workspaces/workspaces.repository';
import { slugify } from '../workspaces/workspaces.service';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './password';
import type { SessionsRepository } from './sessions.repository';
import type { TokenService } from './tokens';
import type { AuthCookieValues } from './cookies';

export interface RequestContext {
  userAgent: string | null;
  ip: string | null;
}

export interface AuthResult extends AuthSessionDto {
  tokens: AuthCookieValues;
}

/**
 * Presenting a rotated refresh token within this window is treated as a benign
 * race (two tabs refreshing at once) rather than theft.
 */
const REUSE_GRACE_MS = 10_000;
const INVALID_CREDENTIALS = 'Invalid email or password';

type RefreshOutcome = { kind: 'ok'; result: AuthResult } | { kind: 'reject'; revokeFamilyId?: string };

export class AuthService {
  constructor(
    private readonly deps: {
      env: Pick<Env, 'REFRESH_TOKEN_TTL_DAYS'>;
      sequelize: Sequelize;
      users: UsersRepository;
      workspaces: WorkspacesRepository;
      sessions: SessionsRepository;
      tokens: TokenService;
    },
  ) {}

  async register(
    input: { name: string; email: string; password: string },
    ctx: RequestContext,
  ): Promise<AuthResult> {
    const { sequelize, users, workspaces } = this.deps;
    // Hash outside the transaction so a slow KDF never holds a DB connection.
    const passwordHash = await hashPassword(input.password);

    return sequelize.transaction(async (tx) => {
      const user = await users.create({ email: input.email, passwordHash, name: input.name }, tx);
      const workspace = await workspaces.createWithOwner(
        {
          name: `${input.name}'s workspace`.slice(0, 120),
          slug: slugify(input.name),
          ownerId: user.id,
        },
        tx,
      );
      const tokens = await this.startSession(user.id, randomUUID(), ctx, tx);
      return { user: toUserDto(user), workspaces: [workspace], tokens };
    });
  }

  async login(input: { email: string; password: string }, ctx: RequestContext): Promise<AuthResult> {
    const { users, workspaces, sequelize } = this.deps;
    const user = await users.findByEmail(input.email);

    if (!user) {
      await verifyAgainstDummy(input.password);
      throw new UnauthorizedError(INVALID_CREDENTIALS);
    }
    const valid = await verifyPassword(user.passwordHash, input.password);
    // Disabled accounts get the same generic error: no account-state oracle.
    if (!valid || user.status !== 'ACTIVE') throw new UnauthorizedError(INVALID_CREDENTIALS);

    const tokens = await sequelize.transaction((tx) => this.startSession(user.id, randomUUID(), ctx, tx));
    await users.touchLastLogin(user.id);
    return { user: toUserDto(user), workspaces: await workspaces.listForUser(user.id), tokens };
  }

  /**
   * Rotates the refresh token. Replaying an already-rotated token (outside the grace
   * window) revokes the whole token family, signing out every device in that chain.
   */
  async refresh(refreshToken: string, ctx: RequestContext): Promise<AuthResult> {
    const { sequelize, sessions, users, workspaces, tokens } = this.deps;
    const hash = tokens.hashRefreshToken(refreshToken);

    const outcome = await sequelize.transaction(async (tx): Promise<RefreshOutcome> => {
      const session = await sessions.findByHashForUpdate(hash, tx);
      if (!session) return { kind: 'reject' };

      if (session.revokedAt) {
        const recentlyRotated = Date.now() - session.revokedAt.getTime() < REUSE_GRACE_MS;
        return recentlyRotated ? { kind: 'reject' } : { kind: 'reject', revokeFamilyId: session.familyId };
      }
      if (session.expiresAt.getTime() <= Date.now()) return { kind: 'reject' };

      const user = await users.findById(session.userId);
      if (!user || user.status !== 'ACTIVE') {
        return { kind: 'reject', revokeFamilyId: session.familyId };
      }

      await sessions.revoke(session.id, tx);
      const fresh = await this.startSession(user.id, session.familyId, ctx, tx);
      return {
        kind: 'ok',
        result: { user: toUserDto(user), workspaces: await workspaces.listForUser(user.id), tokens: fresh },
      };
    });

    if (outcome.kind === 'ok') return outcome.result;
    // Performed after the transaction so the revocation is not rolled back with the rejection.
    if (outcome.revokeFamilyId) await sessions.revokeFamily(outcome.revokeFamilyId);
    throw new UnauthorizedError('Session expired. Please log in again.');
  }

  /** Idempotent: unknown or already-revoked tokens are a no-op. */
  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    const { sequelize, sessions, tokens } = this.deps;
    const hash = tokens.hashRefreshToken(refreshToken);
    await sequelize.transaction(async (tx) => {
      const session = await sessions.findByHashForUpdate(hash, tx);
      if (session) await sessions.revokeFamily(session.familyId, tx);
    });
  }

  async me(userId: string): Promise<AuthSessionDto> {
    const user = await this.deps.users.findById(userId);
    if (!user || user.status !== 'ACTIVE') throw new UnauthorizedError();
    return { user: toUserDto(user), workspaces: await this.deps.workspaces.listForUser(userId) };
  }

  private async startSession(
    userId: string,
    familyId: string,
    ctx: RequestContext,
    tx: Transaction,
  ): Promise<AuthCookieValues> {
    const { sessions, tokens, env } = this.deps;
    const refreshToken = tokens.generateRefreshToken();
    const refreshExpiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
    const session = await sessions.create(
      {
        userId,
        familyId,
        refreshTokenHash: tokens.hashRefreshToken(refreshToken),
        userAgent: ctx.userAgent?.slice(0, 512) ?? null,
        ip: ctx.ip?.slice(0, 64) ?? null,
        expiresAt: refreshExpiresAt,
      },
      tx,
    );
    return {
      accessToken: await tokens.signAccessToken({ userId, sessionId: session.id }),
      refreshToken,
      csrfToken: tokens.generateCsrfToken(),
      refreshExpiresAt,
    };
  }
}
