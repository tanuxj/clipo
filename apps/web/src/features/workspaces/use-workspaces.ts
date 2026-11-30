'use client';

import { useQuery } from '@tanstack/react-query';
import type { WorkspaceDto, WorkspaceMemberDto } from '@clipo/shared-types';
import { apiRequest } from '@/lib/api-client';
import { useSession } from '@/features/auth/use-auth';
import { useWorkspaceStore } from '@/stores/workspace-store';

/** The workspace the user is working in: their stored choice if still valid, else the first. */
export function useActiveWorkspace(): WorkspaceDto | null {
  const { data } = useSession();
  const activeId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const workspaces = data?.workspaces ?? [];
  return workspaces.find((w) => w.id === activeId) ?? workspaces[0] ?? null;
}

export function useWorkspaceMembers(workspaceId: string | undefined) {
  return useQuery({
    queryKey: ['workspaces', workspaceId, 'members'],
    queryFn: () => apiRequest<WorkspaceMemberDto[]>(`/workspaces/${workspaceId}/members`),
    enabled: Boolean(workspaceId),
  });
}
