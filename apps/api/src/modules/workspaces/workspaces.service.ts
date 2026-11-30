import { randomBytes } from 'node:crypto';
import type { Sequelize } from 'sequelize';
import { hasRoleAtLeast, ROLE_RANK, type AssignableRole } from '@clipo/shared-types';
import { ForbiddenError, NotFoundError } from '../../common/errors';
import type { WorkspacesRepository } from './workspaces.repository';
import type { WorkspaceContext, WorkspaceDto, WorkspaceMemberDto } from './workspaces.types';

export function slugify(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  // Random suffix keeps slugs unique without a retry loop.
  return `${base || 'workspace'}-${randomBytes(3).toString('hex')}`;
}

export class WorkspacesService {
  constructor(
    private readonly sequelize: Sequelize,
    private readonly repo: WorkspacesRepository,
  ) {}

  create(userId: string, name: string): Promise<WorkspaceDto> {
    return this.sequelize.transaction((tx) =>
      this.repo.createWithOwner({ name, slug: slugify(name), ownerId: userId }, tx),
    );
  }

  list(userId: string): Promise<WorkspaceDto[]> {
    return this.repo.listForUser(userId);
  }

  async get(ctx: WorkspaceContext): Promise<WorkspaceDto> {
    const ws = await this.repo.findForMember(ctx.workspaceId, ctx.userId);
    if (!ws) throw new NotFoundError('Workspace not found');
    return ws;
  }

  /** Caller must already hold ADMIN (enforced by the route guard). */
  async rename(ctx: WorkspaceContext, name: string): Promise<WorkspaceDto> {
    await this.repo.rename(ctx.workspaceId, name);
    return this.get(ctx);
  }

  listMembers(ctx: WorkspaceContext): Promise<WorkspaceMemberDto[]> {
    return this.repo.listMembers(ctx.workspaceId);
  }

  /**
   * Hierarchy rules:
   * - The OWNER's role never changes here, and nobody changes their own role.
   * - An ADMIN may only manage members ranked below ADMIN and may not grant ADMIN.
   * - An OWNER may grant ADMIN, EDITOR or VIEWER.
   */
  async changeMemberRole(
    ctx: WorkspaceContext,
    targetUserId: string,
    newRole: AssignableRole,
  ): Promise<WorkspaceMemberDto[]> {
    if (targetUserId === ctx.userId) throw new ForbiddenError('You cannot change your own role');
    const target = await this.repo.findMembership(ctx.workspaceId, targetUserId);
    if (!target) throw new NotFoundError('Member not found');
    if (target.role === 'OWNER') throw new ForbiddenError("The owner's role cannot be changed");

    const actorIsOwner = ctx.role === 'OWNER';
    if (!actorIsOwner) {
      if (ROLE_RANK[target.role] >= ROLE_RANK[ctx.role] || ROLE_RANK[newRole] >= ROLE_RANK[ctx.role]) {
        throw new ForbiddenError('You do not have permission to assign that role');
      }
    }
    await this.repo.updateMemberRole(ctx.workspaceId, targetUserId, newRole);
    return this.repo.listMembers(ctx.workspaceId);
  }

  /** Members may leave; removing someone else needs a strictly higher rank. The owner can't be removed. */
  async removeMember(ctx: WorkspaceContext, targetUserId: string): Promise<void> {
    const target = await this.repo.findMembership(ctx.workspaceId, targetUserId);
    if (!target) throw new NotFoundError('Member not found');
    if (target.role === 'OWNER') throw new ForbiddenError('The owner cannot be removed from the workspace');

    const leaving = targetUserId === ctx.userId;
    if (!leaving) {
      if (!hasRoleAtLeast(ctx.role, 'ADMIN') || ROLE_RANK[ctx.role] <= ROLE_RANK[target.role]) {
        throw new ForbiddenError('You do not have permission to remove this member');
      }
    }
    await this.repo.removeMember(ctx.workspaceId, targetUserId);
  }
}
