import type { WorkspaceDto, WorkspaceMemberDto, WorkspaceRole } from '@clipo/shared-types';

export type { WorkspaceDto, WorkspaceMemberDto };

export interface MembershipRecord {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

/** The caller's verified membership; attached to the request by the workspace guard. */
export interface WorkspaceContext {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
