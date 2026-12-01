'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Page, SourceVideoDto, VideoProcessingDto, VideoStatus } from '@clipo/shared-types';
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
    // Processing happens on workers, so the list keeps up on its own while anything on the page is in flight.
    refetchInterval: (query) =>
      query.state.data?.items.some((v) => v.processingStatus === 'QUEUED' || v.processingStatus === 'PROCESSING') ? 2500 : false,
  });
}

export const isActive = (status: string) => status === 'QUEUED' || status === 'PROCESSING';

/** Full pipeline detail for one video: stages, probe result, audio chunks and the event log. */
export function useProcessing(videoId: string | null) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['processing', ws?.id, videoId],
    queryFn: () => apiRequest<VideoProcessingDto>(`/workspaces/${ws!.id}/videos/${videoId}/processing`),
    enabled: Boolean(ws && videoId),
    refetchInterval: (query) => (query.state.data && isActive(query.state.data.status) ? 2000 : false),
  });
}

function useProcessingAction(action: 'cancel' | 'retry') {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (videoId: string) =>
      apiRequest<VideoProcessingDto>(`/workspaces/${ws!.id}/videos/${videoId}/processing/${action}`, { method: 'POST' }),
    onSuccess: (data) => {
      client.setQueryData(['processing', ws?.id, data.videoId], data);
      void client.invalidateQueries({ queryKey: ['videos'] });
      void client.invalidateQueries({ queryKey: ['billing'] }); // quota is held or released
    },
  });
}
export const useCancelProcessing = () => useProcessingAction('cancel');
export const useRetryProcessing = () => useProcessingAction('retry');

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
