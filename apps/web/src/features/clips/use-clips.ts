'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AspectRatio, CaptionSettingsDto, ClipDto, ClipFit, Page } from '@clipo/shared-types';
import { apiRequest } from '@/lib/api-client';
import { queryString } from '@/lib/format';
import { useActiveWorkspace } from '@/features/workspaces/use-workspaces';

const ACTIVE = new Set(['QUEUED', 'PROCESSING', 'RETRYING']);

/** The clip library. It polls while anything is rendering, so progress and completion appear without a refresh. */
export function useClips(params: { page: number; videoId?: string }) {
  const ws = useActiveWorkspace();
  return useQuery({
    queryKey: ['clips', ws?.id, params],
    queryFn: () => apiRequest<Page<ClipDto>>(`/workspaces/${ws!.id}/clips${queryString({ page: params.page, pageSize: 12, videoId: params.videoId })}`),
    enabled: Boolean(ws),
    placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.data?.items.some((c) => ACTIVE.has(c.status)) ? 2500 : false),
  });
}

export interface CreateClipInput {
  videoId: string;
  highlightId?: string;
  aspect: AspectRatio;
  fit: ClipFit;
  captions: CaptionSettingsDto;
}

function useClipMutation<V, R = ClipDto>(run: (workspaceId: string, v: V) => Promise<R>) {
  const ws = useActiveWorkspace();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (v: V) => run(ws!.id, v),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['clips'] }),
  });
}

export const useCreateClip = () =>
  useClipMutation<CreateClipInput>((ws, body) => apiRequest<ClipDto>(`/workspaces/${ws}/clips`, { method: 'POST', body }));

export interface UpdateClipInput {
  title?: string;
  aspect?: AspectRatio;
  fit?: ClipFit;
  centerX?: number | null;
  captions?: CaptionSettingsDto;
  cues?: { start: number; end: number; text: string }[];
}

export const useUpdateClip = () =>
  useClipMutation<{ id: string; changes: UpdateClipInput; render: boolean }>(async (ws, { id, changes, render }) => {
    const updated = await apiRequest<ClipDto>(`/workspaces/${ws}/clips/${id}`, { method: 'PATCH', body: changes });
    return render ? apiRequest<ClipDto>(`/workspaces/${ws}/clips/${id}/render`, { method: 'POST' }) : updated;
  });

export const useRenderClip = () => useClipMutation<string>((ws, id) => apiRequest<ClipDto>(`/workspaces/${ws}/clips/${id}/render`, { method: 'POST' }));
export const useCancelClip = () => useClipMutation<string>((ws, id) => apiRequest<ClipDto>(`/workspaces/${ws}/clips/${id}/cancel`, { method: 'POST' }));
export const useDeleteClip = () => useClipMutation<string, void>((ws, id) => apiRequest<void>(`/workspaces/${ws}/clips/${id}`, { method: 'DELETE' }));

/** Signed URLs are short-lived: fetched when a preview is opened, never stored. */
export function useClipUrl(clipId: string, enabled: boolean, updatedAt: string) {
  const ws = useActiveWorkspace();
  return useQuery({
    // updatedAt in the key so a re-render shows the new file, not a cached URL to the old one.
    queryKey: ['clip-url', ws?.id, clipId, updatedAt],
    queryFn: () => apiRequest<{ url: string }>(`/workspaces/${ws!.id}/clips/${clipId}/download-url?inline=true`),
    enabled: Boolean(ws) && enabled,
    staleTime: 5 * 60_000,
    gcTime: 5 * 60_000,
    retry: false,
  });
}

export async function downloadClip(workspaceId: string, clipId: string): Promise<void> {
  const { url } = await apiRequest<{ url: string }>(`/workspaces/${workspaceId}/clips/${clipId}/download-url`);
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
