import { getLogger } from '../../common/logger/logger';
import type { VideosRepository } from '../videos/videos.repository';
import type { UploadLifecycle } from './upload-lifecycle';

const BATCH = 100;
/** A completion normally takes seconds; this long in FINALIZING means the process died mid-way. */
const STALE_FINALIZING_MINUTES = 15;

/**
 * Housekeeping for uploads that will never finish (spec section 8: clean up abandoned multipart
 * uploads). Idempotent and safe to run from several processes: every state change is an atomic compare-and-set.
 */
export class UploadCleanupService {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly logger = getLogger().child({ component: 'upload-cleanup' });

  constructor(
    private readonly videos: VideosRepository,
    private readonly lifecycle: UploadLifecycle,
  ) {}

  async runOnce(): Promise<{ expired: number; recovered: number }> {
    let expired = 0;
    let recovered = 0;

    // 1) Sessions past their deadline: release provider resources and cancel the video.
    for (const record of await this.videos.listExpiredActiveUploads(BATCH)) {
      if (await this.lifecycle.cancel(record, 'Upload expired before it was completed')) expired++;
    }

    // 2) Finalizations that never finished: hand them back so the client (or step 1) can resolve them.
    for (const record of await this.videos.listStaleFinalizing(STALE_FINALIZING_MINUTES, BATCH)) {
      if (await this.videos.transitionUpload(record.uploadId, ['FINALIZING'], 'INITIATED')) recovered++;
    }

    if (expired || recovered) this.logger.info({ expired, recovered }, 'upload cleanup');
    return { expired, recovered };
  }

  start(intervalMs: number): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.runOnce();
      } catch (err) {
        this.logger.error({ err }, 'upload cleanup failed');
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), intervalMs);
    this.timer.unref();
    void tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.running) await new Promise((r) => setTimeout(r, 25));
  }
}
