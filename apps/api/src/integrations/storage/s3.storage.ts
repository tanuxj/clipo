import type { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl as presign } from '@aws-sdk/s3-request-presigner';
import type { Env } from '../../config/env';
import {
  StorageError,
  type SignedRequest,
  type StorageObjectMetadata,
  type StoragePart,
  type StorageProvider,
} from './storage.types';

export type S3Config = Pick<
  Env,
  | 'R2_ENDPOINT'
  | 'R2_PUBLIC_ENDPOINT'
  | 'R2_REGION'
  | 'R2_BUCKET'
  | 'R2_ACCESS_KEY_ID'
  | 'R2_SECRET_ACCESS_KEY'
  | 'R2_FORCE_PATH_STYLE'
  | 'R2_SIGNED_URL_TTL_SECONDS'
>;

export function createS3Client(config: S3Config, endpoint = config.R2_ENDPOINT): S3Client {
  const options: S3ClientConfig = {
    region: config.R2_REGION,
    endpoint,
    forcePathStyle: config.R2_FORCE_PATH_STYLE,
    credentials: { accessKeyId: config.R2_ACCESS_KEY_ID, secretAccessKey: config.R2_SECRET_ACCESS_KEY },
    // R2 and most S3-compatible stores reject the default CRC32 trailer checksums newer SDKs add,
    // and a checksum baked into a presigned URL would force browsers to compute it.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 3,
  };
  return new S3Client(options);
}

interface AwsError {
  name?: string;
  Code?: string;
  $metadata?: { httpStatusCode?: number };
}

const errorName = (err: unknown): string => (err as AwsError)?.name ?? (err as AwsError)?.Code ?? '';
const httpStatus = (err: unknown): number | undefined => (err as AwsError)?.$metadata?.httpStatusCode;

function isNotFound(err: unknown): boolean {
  return ['NotFound', 'NoSuchKey', 'NoSuchUpload', 'NoSuchBucket'].includes(errorName(err)) || httpStatus(err) === 404;
}

function wrap(operation: string, err: unknown): StorageError {
  if (err instanceof StorageError) return err;
  if (isNotFound(err)) return new StorageError(`${operation}: not found`, 'NOT_FOUND', err);
  if (['InvalidPart', 'InvalidPartOrder', 'EntityTooSmall'].includes(errorName(err))) {
    return new StorageError(`${operation}: invalid parts`, 'INVALID_PART', err);
  }
  const status = httpStatus(err);
  if (status === undefined || status >= 500) return new StorageError(`${operation}: storage unavailable`, 'UNAVAILABLE', err);
  return new StorageError(`${operation} failed`, 'UNKNOWN', err);
}

const quote = (name: string) => name.replace(/[\r\n"\\]/g, '_');

export class S3StorageProvider implements StorageProvider {
  private readonly bucket: string;
  private readonly ttl: number;
  private readonly client: S3Client;
  /** Signs URLs with the browser-facing endpoint; signing itself is offline. */
  private readonly signer: S3Client;

  constructor(config: S3Config) {
    this.bucket = config.R2_BUCKET;
    this.ttl = config.R2_SIGNED_URL_TTL_SECONDS;
    this.client = createS3Client(config);
    this.signer = config.R2_PUBLIC_ENDPOINT
      ? createS3Client(config, config.R2_PUBLIC_ENDPOINT)
      : this.client;
  }

  private expires(seconds?: number): number {
    return Math.min(seconds ?? this.ttl, 3600);
  }

  async createUploadUrl(
    key: string,
    options: { contentType: string; expiresInSeconds?: number },
  ): Promise<SignedRequest> {
    const url = await this.sign('PUT', key, options.expiresInSeconds, options.contentType);
    return { url, headers: { 'Content-Type': options.contentType } };
  }

  async createMultipartUpload(key: string, options: { contentType: string }): Promise<{ uploadId: string }> {
    try {
      const res = await this.client.send(
        new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: options.contentType }),
      );
      if (!res.UploadId) throw new Error('provider returned no UploadId');
      return { uploadId: res.UploadId };
    } catch (err) {
      throw wrap('createMultipartUpload', err);
    }
  }

  async createPartUploadUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    options: { expiresInSeconds?: number } = {},
  ): Promise<string> {
    try {
      return await presign(
        this.signer,
        new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
        { expiresIn: this.expires(options.expiresInSeconds) },
      );
    } catch (err) {
      throw wrap('createPartUploadUrl', err);
    }
  }

  async listParts(key: string, uploadId: string): Promise<StoragePart[]> {
    const parts: StoragePart[] = [];
    let marker: string | undefined;
    try {
      for (;;) {
        const res = await this.client.send(
          new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker, MaxParts: 1000 }),
        );
        for (const p of res.Parts ?? []) {
          if (p.PartNumber !== undefined && p.ETag) {
            parts.push({ partNumber: p.PartNumber, size: Number(p.Size ?? 0), etag: p.ETag });
          }
        }
        if (!res.IsTruncated || res.NextPartNumberMarker === undefined) break;
        marker = String(res.NextPartNumberMarker);
      }
    } catch (err) {
      throw wrap('listParts', err);
    }
    return parts.sort((a, b) => a.partNumber - b.partNumber);
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: Pick<StoragePart, 'partNumber' | 'etag'>[],
  ): Promise<void> {
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [...parts]
              .sort((a, b) => a.partNumber - b.partNumber)
              .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
          },
        }),
      );
    } catch (err) {
      throw wrap('completeMultipartUpload', err);
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
    } catch (err) {
      // Already aborted/completed is fine: abort is idempotent.
      if (isNotFound(err)) return;
      throw wrap('abortMultipartUpload', err);
    }
  }

  async uploadObject(key: string, body: Buffer | Readable | string, options: { contentType: string }): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: options.contentType }),
      );
    } catch (err) {
      throw wrap('uploadObject', err);
    }
  }

  getWorkerUrl(
    method: 'GET' | 'PUT',
    key: string,
    options: { expiresInSeconds?: number; contentType?: string } = {},
  ): Promise<string> {
    return this.sign(method, key, options.expiresInSeconds, options.contentType, {}, this.client);
  }

  private async sign(
    method: 'GET' | 'PUT',
    key: string,
    expiresInSeconds?: number,
    contentType?: string,
    extra: { disposition?: string } = {},
    signer: S3Client = this.signer,
  ): Promise<string> {
    try {
      const command =
        method === 'PUT'
          ? new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType })
          : new GetObjectCommand({
              Bucket: this.bucket,
              Key: key,
              ResponseContentType: contentType,
              ResponseContentDisposition: extra.disposition,
            });
      return await presign(signer, command, { expiresIn: this.expires(expiresInSeconds) });
    } catch (err) {
      throw wrap('getSignedUrl', err);
    }
  }

  getSignedUrl(
    method: 'GET' | 'PUT',
    key: string,
    options: { expiresInSeconds?: number; contentType?: string } = {},
  ): Promise<string> {
    return this.sign(method, key, options.expiresInSeconds, options.contentType);
  }

  getDownloadUrl(
    key: string,
    options: { expiresInSeconds?: number; fileName?: string; inline?: boolean } = {},
  ): Promise<string> {
    const disposition = options.fileName
      ? `${options.inline ? 'inline' : 'attachment'}; filename="${quote(options.fileName)}"`
      : undefined;
    return this.sign('GET', key, options.expiresInSeconds, undefined, { disposition });
  }

  async deleteObject(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err) {
      if (isNotFound(err)) return;
      throw wrap('deleteObject', err);
    }
  }

  async deleteObjects(keys: string[]): Promise<void> {
    try {
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        const res = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        if (res.Errors?.length) {
          throw new StorageError(`deleteObjects: ${res.Errors.length} object(s) could not be deleted`, 'UNKNOWN');
        }
      }
    } catch (err) {
      throw wrap('deleteObjects', err);
    }
  }

  async listObjects(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    try {
      do {
        const res = await this.client.send(
          new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const o of res.Contents ?? []) if (o.Key) keys.push(o.Key);
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
    } catch (err) {
      throw wrap('listObjects', err);
    }
    return keys;
  }

  async objectExists(key: string): Promise<boolean> {
    return (await this.getObjectMetadata(key)) !== null;
  }

  async getObjectMetadata(key: string): Promise<StorageObjectMetadata | null> {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return {
        size: Number(res.ContentLength ?? 0),
        contentType: res.ContentType,
        etag: res.ETag,
        lastModified: res.LastModified,
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw wrap('getObjectMetadata', err);
    }
  }

  async getObjectRange(key: string, start: number, end: number): Promise<Buffer> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=${start}-${end}` }),
      );
      return Buffer.from(await res.Body!.transformToByteArray());
    } catch (err) {
      throw wrap('getObjectRange', err);
    }
  }
}
