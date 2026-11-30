import type { SourceVideoDto, UploadSessionDto, UploadUrlsDto } from '@clipo/shared-types';
import { apiRequest } from '@/lib/api-client';

const base = (workspaceId: string) => `/workspaces/${workspaceId}/uploads`;

export const uploadApi = {
  init: (workspaceId: string, body: { projectId: string; fileName: string; sizeBytes: number; contentType?: string }) =>
    apiRequest<UploadSessionDto>(base(workspaceId), { method: 'POST', body }),
  get: (workspaceId: string, uploadId: string) => apiRequest<UploadSessionDto>(`${base(workspaceId)}/${uploadId}`),
  listActive: (workspaceId: string, projectId?: string) =>
    apiRequest<UploadSessionDto[]>(`${base(workspaceId)}${projectId ? `?projectId=${projectId}` : ''}`),
  urls: (workspaceId: string, uploadId: string, partNumbers?: number[]) =>
    apiRequest<UploadUrlsDto>(`${base(workspaceId)}/${uploadId}/urls`, { method: 'POST', body: { partNumbers } }),
  // Completion verifies size and file signature server-side, which can take a moment for large files.
  complete: (workspaceId: string, uploadId: string) =>
    apiRequest<SourceVideoDto>(`${base(workspaceId)}/${uploadId}/complete`, { method: 'POST', timeoutMs: 120_000 }),
  abort: (workspaceId: string, uploadId: string) =>
    apiRequest<void>(`${base(workspaceId)}/${uploadId}/abort`, { method: 'POST' }),
};
