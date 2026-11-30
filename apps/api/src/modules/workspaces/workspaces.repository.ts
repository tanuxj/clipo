import type { Transaction } from 'sequelize';
import type { WorkspaceRole } from '@clipo/shared-types';
import type { User, Workspace, WorkspaceMember } from '../../database/models';
import type { MembershipRecord, WorkspaceDto, WorkspaceMemberDto } from './workspaces.types';

interface Models {
  Workspace: typeof Workspace;
  WorkspaceMember: typeof WorkspaceMember;
  User: typeof User;
}

export class WorkspacesRepository {
  constructor(private readonly m: Models) {}

  /** Creates a workspace and its OWNER membership. Call inside a transaction. */
  async createWithOwner(
    input: { name: string; slug: string; ownerId: string },
    transaction: Transaction,
  ): Promise<WorkspaceDto> {
    const ws = await this.m.Workspace.create(
      { name: input.name, slug: input.slug, ownerId: input.ownerId },
      { transaction },
    );
    await this.m.WorkspaceMember.create(
      { workspaceId: ws.id, userId: input.ownerId, role: 'OWNER' },
      { transaction },
    );
    return { id: ws.id, name: ws.name, slug: ws.slug, role: 'OWNER', createdAt: ws.createdAt.toISOString() };
  }

  async listForUser(userId: string): Promise<WorkspaceDto[]> {
    const rows = await this.m.WorkspaceMember.findAll({
      where: { userId },
      include: [{ model: this.m.Workspace, as: 'workspace', required: true }],
      order: [['createdAt', 'ASC']],
    });
    return rows.map((r) => {
      const ws = (r as WorkspaceMember & { workspace: Workspace }).workspace;
      return { id: ws.id, name: ws.name, slug: ws.slug, role: r.role, createdAt: ws.createdAt.toISOString() };
    });
  }

  async findMembership(workspaceId: string, userId: string): Promise<MembershipRecord | null> {
    const row = await this.m.WorkspaceMember.findOne({ where: { workspaceId, userId } });
    return row ? { workspaceId: row.workspaceId, userId: row.userId, role: row.role } : null;
  }

  /** Returns the workspace as seen by `userId`; null if it doesn't exist OR they aren't a member. */
  async findForMember(workspaceId: string, userId: string): Promise<WorkspaceDto | null> {
    const membership = await this.findMembership(workspaceId, userId);
    if (!membership) return null;
    const ws = await this.m.Workspace.findByPk(workspaceId);
    if (!ws) return null;
    return {
      id: ws.id,
      name: ws.name,
      slug: ws.slug,
      role: membership.role,
      createdAt: ws.createdAt.toISOString(),
    };
  }

  async rename(workspaceId: string, name: string): Promise<void> {
    await this.m.Workspace.update({ name }, { where: { id: workspaceId } });
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMemberDto[]> {
    const rows = await this.m.WorkspaceMember.findAll({
      where: { workspaceId },
      include: [{ model: this.m.User, as: 'user', required: true, attributes: ['id', 'name', 'email'] }],
      order: [['createdAt', 'ASC']],
    });
    return rows.map((r) => {
      const u = (r as WorkspaceMember & { user: User }).user;
      return {
        userId: u.id,
        name: u.name,
        email: u.email,
        role: r.role,
        joinedAt: r.createdAt.toISOString(),
      };
    });
  }

  async updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<void> {
    await this.m.WorkspaceMember.update({ role }, { where: { workspaceId, userId } });
  }

  async removeMember(workspaceId: string, userId: string): Promise<void> {
    await this.m.WorkspaceMember.destroy({ where: { workspaceId, userId } });
  }
}
