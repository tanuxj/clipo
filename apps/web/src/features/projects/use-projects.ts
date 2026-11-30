'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Page, ProjectDto } from '@clipo/shared-types';
import { apiRequest } from '@/lib/api-client';
import { queryString } from '@/lib/format';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';

export function useProjects(params: { page: number; q?: string; pageSize?: number }) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['projects', ws?.id, params],
    queryFn: () =>
      apiRequest<Page<ProjectDto>>(
        `/workspaces/${ws!.id}/projects${queryString({ page: params.page, pageSize: params.pageSize ?? 12, q: params.q })}`,
      ),
    enabled: Boolean(ws),
    placeholderData: keepPreviousData,
  });
}

export function useProject(projectId: string) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['project', ws?.id, projectId],
    queryFn: () => apiRequest<ProjectDto>(`/workspaces/${ws!.id}/projects/${projectId}`),
    enabled: Boolean(ws),
    retry: false,
  });
}

export function useCreateProject() {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; description?: string }) =>
      apiRequest<ProjectDto>(`/workspaces/${ws!.id}/projects`, { method: 'POST', body }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['projects'] }),
  });
}

export function useUpdateProject(projectId: string) {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { name?: string; description?: string }) =>
      apiRequest<ProjectDto>(`/workspaces/${ws!.id}/projects/${projectId}`, { method: 'PATCH', body }),
    onSuccess: (project) => {
      client.setQueryData(['project', ws?.id, projectId], project);
      void client.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

export function useDeleteProject() {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) =>
      apiRequest<void>(`/workspaces/${ws!.id}/projects/${projectId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['projects'] });
      void client.invalidateQueries({ queryKey: ['videos'] });
    },
  });
}
