import type { QueryClient } from '@tanstack/react-query';
import type { UploadSessionDto } from '@clipo/shared-types';
import { ApiError } from '@/lib/api-client';
import { uploadApi } from './upload-api';
import { isActiveStatus, useUploadStore, type UploadItem } from './upload-store';
import { TransferError, xhrPut } from './xhr-put';

/**
 * Browser-side upload engine. It lives outside React so uploads keep running while the
 * user navigates between pages. Bytes go straight to storage via presigned URLs; the API only
 * hands out URLs and verifies the result.
 */
const MAX_PARALLEL_FILES = 2;
const PART_CONCURRENCY = 3;
const ATTEMPTS = 4; // 1 try + 3 retries, with exponential backoff

const controllers = new Map<string, AbortController>();
let queryClient: QueryClient | null = null;

/** Called once from the app providers so finished uploads can refresh lists. */
export function bindQueryClient(client: QueryClient): void {
  queryClient = client;
}

const store = () => useUploadStore.getState();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function describe(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof TransferError) return err.message;
  return 'Something went wrong while uploading. Try again.';
}

export function startUpload(input: {
  file: File;
  workspaceId: string;
  projectId: string;
  projectName: string;
  /** Existing server-side session to continue (resume after a reload). */
  uploadId?: string;
}): string {
  const id = crypto.randomUUID();
  store().add({
    id,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    projectName: input.projectName,
    file: input.file,
    status: 'queued',
    uploadedBytes: 0,
    totalBytes: input.file.size,
    error: null,
    uploadId: input.uploadId ?? null,
    videoId: null,
  });
  pump();
  return id;
}

export function retryUpload(id: string): void {
  // Keeps uploadId, so the server tells us which parts already exist and only the rest are sent.
  store().patch(id, { status: 'queued', error: null });
  pump();
}

export async function cancelUpload(id: string): Promise<void> {
  const item = store().items.find((i) => i.id === id);
  if (!item) return;
  controllers.get(id)?.abort();
  store().patch(id, { status: 'cancelled', error: null });
  if (item.uploadId) {
    // Best effort: if this fails, the server's expiry cleanup reclaims the storage.
    await uploadApi.abort(item.workspaceId, item.uploadId).catch(() => undefined);
    void queryClient?.invalidateQueries({ queryKey: ['uploads'] });
  }
  pump();
}

export function dismissUpload(id: string): void {
  store().remove(id);
}

function pump(): void {
  const { items } = store();
  let running = items.filter((i) => isActiveStatus(i.status)).length;
  for (const item of items) {
    if (running >= MAX_PARALLEL_FILES) break;
    if (item.status === 'queued') {
      running++;
      void execute(item.id);
    }
  }
}

async function execute(id: string): Promise<void> {
  const controller = new AbortController();
  controllers.set(id, controller);
  const patch = (p: Partial<UploadItem>) => store().patch(id, p);
  const item = () => store().items.find((i) => i.id === id)!;

  try {
    patch({ status: 'starting', error: null });
    const { workspaceId, projectId, file } = item();

    let session: UploadSessionDto;
    if (item().uploadId) {
      session = await uploadApi.get(workspaceId, item().uploadId!);
    } else {
      session = await uploadApi.init(workspaceId, {
        projectId,
        fileName: file.name,
        sizeBytes: file.size,
        contentType: file.type || undefined,
      });
    }
    if (controller.signal.aborted) return;
    patch({ uploadId: session.uploadId, videoId: session.videoId });
    if (session.status !== 'INITIATED') throw new Error(`This upload was ${session.status.toLowerCase()}.`);

    await transfer(id, session, controller.signal);
    if (controller.signal.aborted) return;

    patch({ status: 'finalizing', uploadedBytes: file.size });
    await uploadApi.complete(workspaceId, session.uploadId);
    patch({ status: 'done' });
    void queryClient?.invalidateQueries({ queryKey: ['videos'] });
    void queryClient?.invalidateQueries({ queryKey: ['projects'] });
    void queryClient?.invalidateQueries({ queryKey: ['project'] });
    void queryClient?.invalidateQueries({ queryKey: ['uploads'] });
  } catch (err) {
    if (controller.signal.aborted) return; // cancelUpload already set the final state
    patch({ status: 'error', error: describe(err) });
  } finally {
    controllers.delete(id);
    pump();
  }
}

async function transfer(id: string, session: UploadSessionDto, signal: AbortSignal): Promise<void> {
  const patch = (p: Partial<UploadItem>) => store().patch(id, p);
  const { workspaceId, file } = store().items.find((i) => i.id === id)!;

  if (session.mode === 'SINGLE') {
    patch({ status: 'uploading', uploadedBytes: 0 });
    await withRetries(signal, async () => {
      const urls = await uploadApi.urls(workspaceId, session.uploadId); // fresh URL on every attempt
      await xhrPut(urls.uploadUrl!, file, urls.headers, (loaded) => patch({ uploadedBytes: loaded }), signal);
    });
    return;
  }

  const partSize = session.partSize!;
  const partCount = session.partCount!;
  const have = new Map(session.uploadedParts.map((p) => [p.partNumber, p.size]));
  const pending: number[] = [];
  for (let n = 1; n <= partCount; n++) if (!have.has(n)) pending.push(n);

  let completedBytes = [...have.values()].reduce((a, b) => a + b, 0);
  const inflight = new Map<number, number>();
  const report = () => {
    const sending = [...inflight.values()].reduce((a, b) => a + b, 0);
    patch({ uploadedBytes: Math.min(file.size, completedBytes + sending) });
  };
  patch({ status: 'uploading' });
  report();

  const inner = new AbortController();
  const onOuterAbort = () => inner.abort();
  signal.addEventListener('abort', onOuterAbort, { once: true });

  const uploadPart = async (n: number) => {
    const start = (n - 1) * partSize;
    const blob = file.slice(start, Math.min(start + partSize, file.size));
    await withRetries(inner.signal, async () => {
      inflight.set(n, 0);
      try {
        const urls = await uploadApi.urls(workspaceId, session.uploadId, [n]);
        await xhrPut(
          urls.parts![0]!.url,
          blob,
          urls.headers,
          (loaded) => {
            inflight.set(n, loaded);
            report();
          },
          inner.signal,
        );
        completedBytes += blob.size;
      } finally {
        inflight.delete(n);
        report();
      }
    });
  };

  const worker = async () => {
    for (let n = pending.shift(); n !== undefined; n = pending.shift()) {
      if (inner.signal.aborted) return;
      await uploadPart(n);
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, pending.length) }, worker));
  } catch (err) {
    inner.abort(); // stop sibling parts as soon as one has permanently failed
    throw err;
  } finally {
    signal.removeEventListener('abort', onOuterAbort);
  }
}

/** Retries transient failures with exponential backoff; gives up immediately on cancellation. */
async function withRetries(signal: AbortSignal, fn: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted || (err instanceof TransferError && err.aborted)) throw err;
      // Client errors from the API (validation, expired session) will not fix themselves.
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) throw err;
      if (attempt >= ATTEMPTS - 1) throw err;
      await sleep(500 * 2 ** attempt);
    }
  }
}
