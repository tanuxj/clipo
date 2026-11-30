import { getLogger } from '../../common/logger/logger';
import type { StorageProvider } from '../../integrations/storage/storage.types';
import type { VideosRepository } from '../videos/videos.repository';
import type { UploadRecord } from '../videos/videos.types';

/** Shared teardown for an upload that will never complete (user abort, expiry, video/project delete). */
export class UploadLifecycle {
  private readonly logger = getLogger().child({ component: 'uploads' });

  constructor(
    private readonly videos: VideosRepository,
    private readonly storage: StorageProvider,
  ) {}

  /**
   * Moves INITIATED -> ABORTED (atomically), releases provider-side resources and marks the
   * video CANCELLED. Returns false if the upload was no longer INITIATED (someone else won).
   *
   * The database state is authoritative: if the provider call fails the upload is still
   * ABORTED, and the bucket's "abort incomplete multipart after 1 day" rule reclaims the parts.
   */
  async cancel(record: UploadRecord, reason: string): Promise<boolean> {
    const moved = await this.videos.transitionUpload(record.uploadId, ['INITIATED'], 'ABORTED');
    if (!moved) return false;

    try {
      if (record.mode === 'MULTIPART' && record.storageUploadId) {
        await this.storage.abortMultipartUpload(record.storageKey, record.storageUploadId);
      } else {
        await this.storage.deleteObject(record.storageKey);
      }
    } catch (err) {
      this.logger.warn({ uploadId: record.uploadId, err: (err as Error).message }, 'storage cleanup failed after abort');
    }
    await this.videos.markVideo(record.videoId, { status: 'CANCELLED', errorMessage: reason });
    return true;
  }
}
