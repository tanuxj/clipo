import { z } from 'zod';
import { ASSIGNABLE_ROLES } from '@clipo/shared-types';

const name = z.string().trim().min(1, 'Name is required').max(120);

export const createWorkspaceBody = z.object({ name });
export const renameWorkspaceBody = z.object({ name });

export const workspaceParams = z.object({ workspaceId: z.uuid() });
export const memberParams = z.object({ workspaceId: z.uuid(), userId: z.uuid() });

export const changeRoleBody = z.object({ role: z.enum(ASSIGNABLE_ROLES) });

export type CreateWorkspaceBody = z.infer<typeof createWorkspaceBody>;
export type ChangeRoleBody = z.infer<typeof changeRoleBody>;
