import { z } from 'zod';

export const initUploadBody = z.object({
  projectId: z.uuid(),
  fileName: z.string().trim().min(1, 'File name is required').max(1000),
  sizeBytes: z.number().int().positive(),
  contentType: z.string().trim().max(100).optional(),
});

export const uploadParams = z.object({ workspaceId: z.uuid(), uploadId: z.uuid() });
export const workspaceOnlyParams = z.object({ workspaceId: z.uuid() });

export const urlsBody = z.object({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).max(100).optional(),
});

export const listUploadsQuery = z.object({ projectId: z.uuid().optional() });

export type InitUploadBody = z.infer<typeof initUploadBody>;
export type UrlsBody = z.infer<typeof urlsBody>;
