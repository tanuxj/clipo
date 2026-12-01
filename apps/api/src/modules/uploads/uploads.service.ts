import { randomUUID } from 'node:crypto';
import type { Sequelize } from 'sequelize';
import {
  VIDEO_FORMATS,
  videoExtensionOf,
  type SourceVideoDto,
  type UploadSessionDto,
  type UploadUrlsDto,
} from '@clipo/shared-types';
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError } from '../../common/errors';
import { getLogger } from '../../common/logger/logger';
import type { Env } from '../../config/env';
import { originalVideoKey, sanitizeFileName } from '../../integrations/storage/storage.keys';
import { StorageError, type StorageProvider } from '../../integrations/storage/storage.types';
import type { ProcessingService } from '../processing/processing.service';
import type { EntitlementsService } from '../billing/entitlements.service';
import type { ProjectsRepository } from '../projects/projects.repository';
import type { VideosRepository } from '../videos/videos.repository';
import type { UploadRecord } from '../videos/videos.types';
import type { WorkspaceContext } from '../workspaces/workspaces.types';
import { matchesVideoSignature, SIGNATURE_BYTES } from './file-signature';
import type { UploadLifecycle } from './upload-lifecycle';
import type { InitUploadBody } from './uploads.validation';

type UploadEnv = Pick<
  Env,
  | 'UPLOAD_MAX_BYTES'
  | 'UPLOAD_MULTIPART_THRESHOLD_BYTES'
  | 'UPLOAD_PART_SIZE_BYTES'
  | 'UPLOAD_MAX_ACTIVE_PER_WORKSPACE'
  | 'UPLOAD_SESSION_TTL_HOURS'
  | 'R2_SIGNED_URL_TTL_SECONDS'
>;

const MIN_FILE_BYTES = 12; // smallest thing that can carry a container signature
const MAX_PARTS = 9_500; // provider limit is 10,000; leave headroom
const MAX_PART_URLS_PER_REQUEST = 100;
const MiB = 1024 * 1024;
const KNOWN_CONTENT_TYPES = new Set<string>(Object.values(VIDEO_FORMATS).map((f) => f.contentType));

/** Decides single vs multipart and the part layout for a file of `size` bytes. */
export function planUpload(size: number, env: Pick<UploadEnv, 'UPLOAD_MULTIPART_THRESHOLD_BYTES' | 'UPLOAD_PART_SIZE_BYTES'>) {
  if (size <= env.UPLOAD_MULTIPART_THRESHOLD_BYTES) {
    return { mode: 'SINGLE' as const, partSize: null, partCount: null };
  }
  // Grow parts in whole MiB if the configured size would exceed the provider's part limit.
  const needed = Math.ceil(size / MAX_PARTS / MiB) * MiB;
  const partSize = Math.max(env.UPLOAD_PART_SIZE_BYTES, needed);
  return { mode: 'MULTIPART' as const, partSize, partCount: Math.ceil(size / partSize) };
}

export class UploadsService {
  private readonly logger = getLogger().child({ component: 'uploads' });

  constructor(
    private readonly deps: {
      env: UploadEnv;
      sequelize: Sequelize;
      videos: VideosRepository;
      projects: ProjectsRepository;
      storage: StorageProvider;
      lifecycle: UploadLifecycle;
      entitlements: EntitlementsService;
      processing: ProcessingService;
    },
  ) {}

  // ---- start ---------------------------------------------------------------

  async init(ctx: WorkspaceContext, input: InitUploadBody): Promise<UploadSessionDto> {
    const { env, sequelize, videos, projects, storage } = this.deps;

    const fileName = sanitizeFileName(input.fileName);
    const extension = videoExtensionOf(fileName);
    if (!extension) {
      throw new AppError(422, 'UNSUPPORTED_FILE_TYPE', `Unsupported file type. Allowed: ${Object.keys(VIDEO_FORMATS).join(', ')}.`);
    }
    const declared = input.contentType?.toLowerCase();
    if (declared && declared !== 'application/octet-stream' && !KNOWN_CONTENT_TYPES.has(declared)) {
      throw new AppError(422, 'UNSUPPORTED_FILE_TYPE', 'This file does not look like a supported video.');
    }
    if (input.sizeBytes < MIN_FILE_BYTES) {
      throw new AppError(422, 'FILE_TOO_SMALL', 'This file is too small to be a video.');
    }
    if (input.sizeBytes > env.UPLOAD_MAX_BYTES) {
      throw new AppError(413, 'FILE_TOO_LARGE', `Files can be at most ${Math.floor(env.UPLOAD_MAX_BYTES / MiB)} MiB.`);
    }

    // Ownership: the project must live in the caller's workspace (404 otherwise).
    if (!(await projects.findById(ctx.workspaceId, input.projectId))) throw new NotFoundError('Project not found');

    // Plan check: an active subscription and room in its storage allowance.
    await this.deps.entitlements.assertStorageAvailable(ctx.workspaceId, input.sizeBytes);

    if ((await videos.countActiveUploads(ctx.workspaceId)) >= env.UPLOAD_MAX_ACTIVE_PER_WORKSPACE) {
      throw new AppError(429, 'TOO_MANY_UPLOADS', 'Too many uploads in progress. Finish or cancel one first.');
    }

    const contentType = VIDEO_FORMATS[extension].contentType; // canonical type, regardless of what the browser sent
    const plan = planUpload(input.sizeBytes, env);
    const videoId = randomUUID();
    const storageKey = originalVideoKey(ctx.workspaceId, input.projectId, videoId, extension);
    const expiresAt = new Date(Date.now() + env.UPLOAD_SESSION_TTL_HOURS * 3_600_000);

    const storageUploadId =
      plan.mode === 'MULTIPART'
        ? (await this.storage('start upload', () => storage.createMultipartUpload(storageKey, { contentType }))).uploadId
        : null;

    let uploadId: string;
    try {
      uploadId = await sequelize.transaction((tx) =>
        videos.createWithUpload(
          {
            videoId,
            workspaceId: ctx.workspaceId,
            projectId: input.projectId,
            uploadedBy: ctx.userId,
            fileName,
            contentType,
            sizeBytes: input.sizeBytes,
            storageKey,
            expiresAt,
            storageUploadId,
            ...plan,
          },
          tx,
        ),
      );
    } catch (err) {
      // Do not leave an orphaned multipart upload behind if the database write failed.
      if (storageUploadId) await storage.abortMultipartUpload(storageKey, storageUploadId).catch(() => undefined);
      throw err;
    }

    return {
      uploadId,
      videoId,
      projectId: input.projectId,
      fileName,
      sizeBytes: input.sizeBytes,
      contentType,
      mode: plan.mode,
      status: 'INITIATED',
      partSize: plan.partSize,
      partCount: plan.partCount,
      uploadedParts: [],
      expiresAt: expiresAt.toISOString(),
    };
  }

  // ---- read ----------------------------------------------------------------

  /** Includes the parts the provider already holds, which is what lets an interrupted upload resume. */
  async get(ctx: WorkspaceContext, uploadId: string): Promise<UploadSessionDto> {
    const record = await this.require(ctx, uploadId);
    return this.toSession(record, await this.partsOf(record));
  }

  async listActive(ctx: WorkspaceContext, projectId?: string): Promise<UploadSessionDto[]> {
    const records = await this.deps.videos.listActiveUploads(ctx.workspaceId, projectId);
    return records.map((r) => this.toSession(r, []));
  }

  // ---- signed URLs ---------------------------------------------------------

  async createUrls(ctx: WorkspaceContext, uploadId: string, partNumbers?: number[]): Promise<UploadUrlsDto> {
    const record = await this.require(ctx, uploadId);
    this.assertWritable(record);
    const { storage, env } = this.deps;
    const expiresInSeconds = env.R2_SIGNED_URL_TTL_SECONDS;

    if (record.mode === 'SINGLE') {
      const signed = await this.storage('sign upload', () =>
        storage.createUploadUrl(record.storageKey, { contentType: record.contentType, expiresInSeconds }),
      );
      return { uploadUrl: signed.url, headers: signed.headers, expiresInSeconds };
    }

    const numbers = [...new Set(partNumbers ?? [])];
    if (numbers.length === 0 || numbers.length > MAX_PART_URLS_PER_REQUEST) {
      throw new AppError(422, 'VALIDATION_ERROR', `Request between 1 and ${MAX_PART_URLS_PER_REQUEST} part numbers.`);
    }
    if (numbers.some((n) => n < 1 || n > record.partCount!)) {
      throw new AppError(422, 'VALIDATION_ERROR', `Part numbers must be between 1 and ${record.partCount}.`);
    }
    const parts = await this.storage('sign parts', () =>
      Promise.all(
        numbers.map(async (partNumber) => ({
          partNumber,
          url: await storage.createPartUploadUrl(record.storageKey, record.storageUploadId!, partNumber, { expiresInSeconds }),
        })),
      ),
    );
    return { parts, headers: {}, expiresInSeconds };
  }

  // ---- finish --------------------------------------------------------------

  /**
   * Verifies and finalises an upload. The video is only marked UPLOADED after the provider
   * confirms the object exists with the declared size and a signature matching its format.
   * Safe to call repeatedly: a finished upload returns the same video.
   */
  async complete(ctx: WorkspaceContext, uploadId: string): Promise<SourceVideoDto> {
    const { videos, storage, sequelize } = this.deps;
    const record = await this.require(ctx, uploadId);

    if (record.status === 'COMPLETED') return this.videoDto(ctx, record);
    if (record.status === 'FINALIZING') throw new ConflictError('This upload is already being finalized.');
    if (record.status !== 'INITIATED') throw new ConflictError(`This upload was ${record.status.toLowerCase()} and cannot be completed.`);
    if (record.expiresAt.getTime() <= Date.now()) throw new AppError(410, 'UPLOAD_EXPIRED', 'This upload session has expired. Start a new upload.');

    // Atomic claim: only one concurrent request proceeds past this line.
    if (!(await videos.transitionUpload(uploadId, ['INITIATED'], 'FINALIZING'))) {
      throw new ConflictError('This upload is already being finalized.');
    }

    try {
      if (record.mode === 'MULTIPART') {
        const parts = await this.storage('list parts', () => storage.listParts(record.storageKey, record.storageUploadId!));
        const problem = this.checkParts(record, parts.map((p) => ({ n: p.partNumber, size: p.size })));
        if (problem) {
          throw new AppError(422, 'UPLOAD_INCOMPLETE', problem); // retryable: claim released below
        }
        try {
          await storage.completeMultipartUpload(record.storageKey, record.storageUploadId!, parts);
        } catch (err) {
          if (err instanceof StorageError && err.code === 'INVALID_PART') {
            throw new AppError(422, 'UPLOAD_INCOMPLETE', 'Some parts were rejected by storage. Re-upload them and try again.');
          }
          throw err;
        }
      }

      const meta = await this.storage('verify upload', () => storage.getObjectMetadata(record.storageKey));
      if (!meta) {
        throw new AppError(409, 'UPLOAD_NOT_FOUND', 'The file has not finished uploading yet.');
      }
      if (meta.size !== record.sizeBytes) {
        return await this.reject(record, `File size ${meta.size} does not match the declared ${record.sizeBytes} bytes.`);
      }
      const extension = videoExtensionOf(record.storageKey)!;
      const head = await this.storage('verify upload', () => storage.getObjectRange(record.storageKey, 0, SIGNATURE_BYTES - 1));
      if (!matchesVideoSignature(extension, head)) {
        return await this.reject(record, `The file content is not a valid .${extension} video.`);
      }

      const now = new Date();
      await sequelize.transaction(async (tx) => {
        await videos.transitionUpload(uploadId, ['FINALIZING'], 'COMPLETED', { completedAt: now }, tx);
        await videos.markVideo(record.videoId, { status: 'UPLOADED', uploadedAt: now }, tx);
        // Same transaction: the processing job and its queue message exist if and only if the upload is complete.
        await this.deps.processing.enqueueRun(record.workspaceId, record.videoId, tx);
      });
      return this.videoDto(ctx, record);
    } catch (err) {
      // Release the claim on ANY failure so the upload is never stuck in FINALIZING. This is a
      // compare-and-set: it is a no-op if we already reached COMPLETED or FAILED (terminal).
      await videos.transitionUpload(uploadId, ['FINALIZING'], 'INITIATED').catch(() => undefined);
      if (err instanceof AppError) throw err;
      this.logger.error({ uploadId, err }, 'upload completion failed');
      throw err instanceof StorageError ? new ServiceUnavailableError('Storage is temporarily unavailable. Try again.', err) : err;
    }
  }

  async abort(ctx: WorkspaceContext, uploadId: string): Promise<void> {
    const record = await this.require(ctx, uploadId);
    if (record.status === 'ABORTED' || record.status === 'FAILED') return; // idempotent
    if (record.status === 'COMPLETED') throw new ConflictError('This upload is already complete. Delete the video instead.');
    if (record.status === 'FINALIZING') throw new ConflictError('This upload is being finalized.');
    await this.deps.lifecycle.cancel(record, 'Upload cancelled');
  }

  // ---- helpers -------------------------------------------------------------

  private async require(ctx: WorkspaceContext, uploadId: string): Promise<UploadRecord> {
    const record = await this.deps.videos.findUpload(ctx.workspaceId, uploadId);
    if (!record) throw new NotFoundError('Upload not found');
    return record;
  }

  private assertWritable(record: UploadRecord): void {
    if (record.status !== 'INITIATED') throw new ConflictError(`This upload is ${record.status.toLowerCase()}.`);
    if (record.expiresAt.getTime() <= Date.now()) throw new AppError(410, 'UPLOAD_EXPIRED', 'This upload session has expired. Start a new upload.');
  }

  /** Expected sizes are fully determined by the plan, so wrong data is caught before assembly. */
  private checkParts(record: UploadRecord, parts: { n: number; size: number }[]): string | null {
    const { partSize, partCount, sizeBytes } = record;
    const have = new Map(parts.map((p) => [p.n, p.size]));
    const missing: number[] = [];
    for (let n = 1; n <= partCount!; n++) if (!have.has(n)) missing.push(n);
    if (missing.length) {
      return `Missing part${missing.length > 1 ? 's' : ''}: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? '…' : ''}.`;
    }
    for (let n = 1; n <= partCount!; n++) {
      const expected = n < partCount! ? partSize! : sizeBytes - partSize! * (partCount! - 1);
      if (have.get(n) !== expected) return `Part ${n} has the wrong size (expected ${expected} bytes).`;
    }
    return null;
  }

  /** Terminal failure: the bytes are wrong, so remove them and say why. */
  private async reject(record: UploadRecord, message: string): Promise<never> {
    const { videos, storage } = this.deps;
    await storage.deleteObject(record.storageKey).catch((err) =>
      this.logger.warn({ uploadId: record.uploadId, err: (err as Error).message }, 'could not delete rejected object'),
    );
    await videos.transitionUpload(record.uploadId, ['FINALIZING'], 'FAILED');
    await videos.markVideo(record.videoId, { status: 'FAILED', errorMessage: message });
    throw new AppError(422, 'UPLOAD_REJECTED', message);
  }

  private async partsOf(record: UploadRecord): Promise<{ partNumber: number; size: number }[]> {
    if (record.mode !== 'MULTIPART' || record.status !== 'INITIATED') return [];
    try {
      const parts = await this.deps.storage.listParts(record.storageKey, record.storageUploadId!);
      return parts.map((p) => ({ partNumber: p.partNumber, size: p.size }));
    } catch (err) {
      if (err instanceof StorageError && err.code === 'NOT_FOUND') return [];
      throw new ServiceUnavailableError('Storage is temporarily unavailable. Try again.', err);
    }
  }

  private toSession(r: UploadRecord, uploadedParts: { partNumber: number; size: number }[]): UploadSessionDto {
    return {
      uploadId: r.uploadId,
      videoId: r.videoId,
      projectId: r.projectId,
      fileName: r.fileName,
      sizeBytes: r.sizeBytes,
      contentType: r.contentType,
      mode: r.mode,
      status: r.status,
      partSize: r.partSize,
      partCount: r.partCount,
      uploadedParts,
      expiresAt: r.expiresAt.toISOString(),
    };
  }

  private async videoDto(ctx: WorkspaceContext, record: UploadRecord): Promise<SourceVideoDto> {
    const dto = await this.deps.videos.findVideoDto(ctx.workspaceId, record.videoId);
    if (!dto) throw new NotFoundError('Video not found');
    return dto;
  }

  /** Converts provider outages into a clean 503 and keeps everything else as-is. */
  private async storage<T>(action: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof StorageError) {
        this.logger.error({ action, code: err.code, err: err.message }, 'storage operation failed');
        throw new ServiceUnavailableError('Storage is temporarily unavailable. Try again.', err);
      }
      throw err;
    }
  }
}
