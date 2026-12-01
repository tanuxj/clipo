import { VIDEO_STATUSES, type Page, type SourceVideoDto } from '@clipo/shared-types';
import { z } from 'zod';
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError } from '../../common/errors';
import { paginationQuery } from '../../common/utils/pagination';
import { StorageError, type StorageProvider } from '../../integrations/storage/storage.types';
import type { UploadLifecycle } from '../uploads/upload-lifecycle';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import type { ProcessingService } from '../processing/processing.service';
import type { VideosRepository } from './videos.repository';

export const videoParams = z.object({ workspaceId: z.uuid(), videoId: z.uuid() });
export const listVideosQuery = z.object({
  ...paginationQuery,
  projectId: z.uuid().optional(),
  status: z.enum(VIDEO_STATUSES).optional(),
  q: z.string().trim().max(120).optional(),
});
export const downloadQuery = z.object({
  inline: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});
export type ListVideosQuery = z.infer<typeof listVideosQuery>;

export class VideosService {
  constructor(
    private readonly videos: VideosRepository,
    private readonly storage: StorageProvider,
    private readonly lifecycle: UploadLifecycle,
    private readonly signedUrlTtlSeconds: number,
    private readonly processing: ProcessingService,
  ) {}

  list(ctx: WorkspaceContext, query: ListVideosQuery): Promise<Page<SourceVideoDto>> {
    return this.videos.listVideos(ctx.workspaceId, query);
  }

  async get(ctx: WorkspaceContext, videoId: string): Promise<SourceVideoDto> {
    const dto = await this.videos.findVideoDto(ctx.workspaceId, videoId);
    if (!dto) throw new NotFoundError('Video not found');
    return dto;
  }

  /** Short-lived signed URL, generated only after the membership guard has passed. */
  async downloadUrl(
    ctx: WorkspaceContext,
    videoId: string,
    inline: boolean,
  ): Promise<{ url: string; expiresInSeconds: number }> {
    const record = await this.videos.findVideoRecord(ctx.workspaceId, videoId);
    if (!record) throw new NotFoundError('Video not found');
    if (record.status !== 'UPLOADED') throw new AppError(409, 'VIDEO_NOT_READY', 'This video has not finished uploading.');
    try {
      const url = await this.storage.getDownloadUrl(record.storageKey, {
        fileName: record.fileName,
        inline,
        expiresInSeconds: this.signedUrlTtlSeconds,
      });
      return { url, expiresInSeconds: this.signedUrlTtlSeconds };
    } catch (err) {
      throw err instanceof StorageError ? new ServiceUnavailableError('Storage is temporarily unavailable.', err) : err;
    }
  }

  /**
   * Removes the stored object first, then the row. If storage is down the request fails and
   * nothing changes, so the database never claims a video is gone while its bytes remain.
   */
  async delete(ctx: WorkspaceContext, videoId: string): Promise<void> {
    const record = await this.videos.findVideoRecord(ctx.workspaceId, videoId);
    if (!record) throw new NotFoundError('Video not found');

    const upload = await this.videos.findUploadByVideo(ctx.workspaceId, videoId);
    if (upload?.status === 'FINALIZING') throw new ConflictError('This video is being finalized. Try again in a moment.');
    if (upload?.status === 'INITIATED') await this.lifecycle.cancel(upload, 'Video deleted');

    // Derived data first (audio chunks, held quota); if storage is down nothing has changed yet.
    await this.processing.cleanupForDelete(ctx.workspaceId, record.projectId, videoId);
    try {
      await this.storage.deleteObject(record.storageKey);
    } catch (err) {
      throw err instanceof StorageError ? new ServiceUnavailableError('Storage is temporarily unavailable. Try again.', err) : err;
    }
    await this.videos.deleteVideo(ctx.workspaceId, videoId);
  }
}
