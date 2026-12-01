import type { Readable } from 'node:stream';

export interface StoragePart {
  partNumber: number;
  size: number;
  etag: string;
}

export interface StorageObjectMetadata {
  size: number;
  contentType: string | undefined;
  etag: string | undefined;
  lastModified: Date | undefined;
}

export interface SignedRequest {
  url: string;
  /** Headers the caller must send exactly as given (they are part of the signature). */
  headers: Record<string, string>;
}

/**
 * Provider-neutral object storage (spec section 8). Callers deal in object keys
 * only; signed URLs are generated on demand and never persisted. Cloudflare R2
 * is the production implementation; everything provider-specific stays behind this interface.
 */
export interface StorageProvider {
  createUploadUrl(key: string, options: { contentType: string; expiresInSeconds?: number }): Promise<SignedRequest>;

  createMultipartUpload(key: string, options: { contentType: string }): Promise<{ uploadId: string }>;
  createPartUploadUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    options?: { expiresInSeconds?: number },
  ): Promise<string>;
  listParts(key: string, uploadId: string): Promise<StoragePart[]>;
  completeMultipartUpload(key: string, uploadId: string, parts: Pick<StoragePart, 'partNumber' | 'etag'>[]): Promise<void>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;

  uploadObject(key: string, body: Buffer | Readable | string, options: { contentType: string }): Promise<void>;

  getSignedUrl(
    method: 'GET' | 'PUT',
    key: string,
    options?: { expiresInSeconds?: number; contentType?: string },
  ): Promise<string>;
  /**
   * Signed URL for a trusted worker inside the private network. Uses the internal endpoint, unlike
   * getSignedUrl (browser-facing); on Cloudflare R2 the two are the same.
   */
  getWorkerUrl(
    method: 'GET' | 'PUT',
    key: string,
    options?: { expiresInSeconds?: number; contentType?: string },
  ): Promise<string>;
  getDownloadUrl(
    key: string,
    options?: { expiresInSeconds?: number; fileName?: string; inline?: boolean },
  ): Promise<string>;

  /** Idempotent: deleting a missing object succeeds. */
  deleteObject(key: string): Promise<void>;
  deleteObjects(keys: string[]): Promise<void>;
  listObjects(prefix: string): Promise<string[]>;

  objectExists(key: string): Promise<boolean>;
  /** null when the object does not exist. */
  getObjectMetadata(key: string): Promise<StorageObjectMetadata | null>;
  /** Inclusive byte range, e.g. the first bytes of a file for signature checks. */
  getObjectRange(key: string, start: number, end: number): Promise<Buffer>;
}

/** The provider rejected or failed an operation. `cause` holds the SDK error; never shown to clients. */
export class StorageError extends Error {
  constructor(
    message: string,
    public readonly code: 'NOT_FOUND' | 'INVALID_PART' | 'UNAVAILABLE' | 'UNKNOWN' = 'UNKNOWN',
    cause?: unknown,
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = 'StorageError';
  }
}
