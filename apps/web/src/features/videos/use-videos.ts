'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Page, SourceVideoDto, VideoStatus } from '@clipo/shared-types';
import { apiRequest } from '@/lib/api-client';
import { queryString } from '@/lib/format';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';

export interface VideoFilters {
  page: number;
  pageSize?: number;
  projectId?: string;
  status?: VideoStatus;
  q?: string;
}

export function useVideos(filters: VideoFilters) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['videos', ws?.id, filters],
    queryFn: () =>
      apiRequest<Page<SourceVideoDto>>(
        `/workspaces/${ws!.id}/videos${queryString({ ...filters, pageSize: filters.pageSize ?? 10 })}`,
      ),
    enabled: Boolean(ws),
    placeholderData: keepPreviousData,
  });
}

/** Signed URLs are short-lived and never cached for long; fetched only when a preview is opened. */
export function useVideoUrl(videoId: string | null, inline: boolean) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['video-url', ws?.id, videoId, inline],
    queryFn: () =>
      apiRequest<{ url: string; expiresInSeconds: number }>(
        `/workspaces/${ws!.id}/videos/${videoId}/download-url${queryString({ inline })}`,
      ),
    enabled: Boolean(ws && videoId),
    staleTime: 5 * 60_000,
    gcTime: 5 * 60_000,
    retry: false,
  });
}

export function useDeleteVideo() {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (videoId: string) => apiRequest<void>(`/workspaces/${ws!.id}/videos/${videoId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['videos'] });
      void client.invalidateQueries({ queryKey: ['projects'] });
      void client.invalidateQueries({ queryKey: ['project'] });
    },
  });
}

/** Opens a signed download in the browser without navigating away from the app. */
export async function downloadVideo(workspaceId: string, videoId: string): Promise<void> {
  const { url } = await apiRequest<{ url: string }>(`/workspaces/${workspaceId}/videos/${videoId}/download-url`);
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
