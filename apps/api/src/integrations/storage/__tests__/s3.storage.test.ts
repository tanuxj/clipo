import { randomUUID } from 'node:crypto';
import { parseEnv } from '../../../config/env';
import { S3StorageProvider } from '../s3.storage';
import { StorageError } from '../storage.types';

/** Runs against the real S3-compatible store from docker-compose (bucket clipo-test). */
const storage = new S3StorageProvider(parseEnv(process.env));
const prefix = `test/${randomUUID()}/`;
const MiB = 1024 * 1024;

const put = (url: string, body: Buffer, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'PUT', body: new Uint8Array(body), headers });

afterAll(async () => {
  await storage.deleteObjects(await storage.listObjects(prefix));
});

describe('single upload via presigned URL', () => {
  it('uploads from a "browser" (plain fetch), then reports existence, metadata and range reads', async () => {
    const key = `${prefix}single.bin`;
    const body = Buffer.from('hello clipo storage');
    const signed = await storage.createUploadUrl(key, { contentType: 'video/mp4' });

    expect(await storage.objectExists(key)).toBe(false);
    const res = await put(signed.url, body, signed.headers);
    expect(res.status).toBe(200);

    expect(await storage.objectExists(key)).toBe(true);
    const meta = await storage.getObjectMetadata(key);
    expect(meta).toMatchObject({ size: body.length, contentType: 'video/mp4' });
    expect((await storage.getObjectRange(key, 0, 4)).toString()).toBe('hello');
  });

  it('rejects a tampered signature', async () => {
    const signed = await storage.createUploadUrl(`${prefix}tampered.bin`, { contentType: 'video/mp4' });
    const tampered = signed.url.replace(/X-Amz-Signature=[0-9a-f]+/, 'X-Amz-Signature=' + '0'.repeat(64));
    const res = await put(tampered, Buffer.from('x'), signed.headers);
    expect(res.status).toBe(403);
    expect(await storage.objectExists(`${prefix}tampered.bin`)).toBe(false);
  });

  it('rejects an upload to a different key than the one that was signed', async () => {
    const signed = await storage.createUploadUrl(`${prefix}signed-key.bin`, { contentType: 'video/mp4' });
    const other = signed.url.replace('signed-key.bin', 'other-key.bin');
    expect((await put(other, Buffer.from('x'), signed.headers)).status).toBe(403);
  });

  it('refuses an expired URL', async () => {
    const signed = await storage.createUploadUrl(`${prefix}expired.bin`, {
      contentType: 'video/mp4',
      expiresInSeconds: 1,
    });
    await new Promise((r) => setTimeout(r, 2200));
    expect((await put(signed.url, Buffer.from('x'), signed.headers)).status).toBe(403);
  });
});

describe('multipart upload', () => {
  it('uploads parts independently, lists them, completes, and the object has the full size', async () => {
    const key = `${prefix}multi.bin`;
    const { uploadId } = await storage.createMultipartUpload(key, { contentType: 'video/mp4' });

    const sizes = [5 * MiB, 5 * MiB, 1 * MiB];
    // Upload out of order, as a concurrent browser uploader would.
    for (const n of [2, 3, 1]) {
      const url = await storage.createPartUploadUrl(key, uploadId, n);
      const res = await put(url, Buffer.alloc(sizes[n - 1]!, n));
      expect(res.status).toBe(200);
    }

    const parts = await storage.listParts(key, uploadId);
    expect(parts.map((p) => [p.partNumber, p.size])).toEqual([
      [1, 5 * MiB],
      [2, 5 * MiB],
      [3, 1 * MiB],
    ]);

    expect(await storage.objectExists(key)).toBe(false); // not visible until completed
    await storage.completeMultipartUpload(key, uploadId, parts);
    expect((await storage.getObjectMetadata(key))!.size).toBe(11 * MiB);
    // Parts were assembled in numeric order.
    expect((await storage.getObjectRange(key, 0, 0))[0]).toBe(1);
    expect((await storage.getObjectRange(key, 5 * MiB, 5 * MiB))[0]).toBe(2);
    expect((await storage.getObjectRange(key, 10 * MiB, 10 * MiB))[0]).toBe(3);
  });

  it('lists only the parts uploaded so far (what resume relies on)', async () => {
    const key = `${prefix}partial.bin`;
    const { uploadId } = await storage.createMultipartUpload(key, { contentType: 'video/mp4' });
    await put(await storage.createPartUploadUrl(key, uploadId, 1), Buffer.alloc(5 * MiB));
    expect((await storage.listParts(key, uploadId)).map((p) => p.partNumber)).toEqual([1]);
    await storage.abortMultipartUpload(key, uploadId);
  });

  it('aborts: the upload id dies, and abort is idempotent', async () => {
    const key = `${prefix}aborted.bin`;
    const { uploadId } = await storage.createMultipartUpload(key, { contentType: 'video/mp4' });
    await storage.abortMultipartUpload(key, uploadId);
    await storage.abortMultipartUpload(key, uploadId); // no throw
    await expect(storage.listParts(key, uploadId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await storage.objectExists(key)).toBe(false);
  });

  it('refuses to complete with a part that does not exist', async () => {
    const key = `${prefix}bad-complete.bin`;
    const { uploadId } = await storage.createMultipartUpload(key, { contentType: 'video/mp4' });
    await expect(
      storage.completeMultipartUpload(key, uploadId, [{ partNumber: 1, etag: '"deadbeef"' }]),
    ).rejects.toBeInstanceOf(StorageError);
    await storage.abortMultipartUpload(key, uploadId);
  });
});

describe('downloads, listing and deletion', () => {
  it('serves content through a signed GET with a download file name', async () => {
    const key = `${prefix}download.bin`;
    await storage.uploadObject(key, Buffer.from('payload'), { contentType: 'video/mp4' });

    const url = await storage.getDownloadUrl(key, { fileName: 'My "Clip".mp4' });
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('payload');
    const disposition = res.headers.get('content-disposition') ?? '';
    expect(disposition).toContain('attachment');
    expect(disposition).not.toContain('"Clip"'); // quotes in names are neutralised
  });

  it('does not serve a private object without a signature', async () => {
    const key = `${prefix}private.bin`;
    await storage.uploadObject(key, Buffer.from('secret'), { contentType: 'video/mp4' });
    const url = (await storage.getDownloadUrl(key)).split('?')[0]!;
    expect((await fetch(url)).status).toBe(403);
  });

  it('lists by prefix, deletes in bulk, and treats missing objects as already deleted', async () => {
    const dir = `${prefix}bulk/`;
    for (const n of ['a', 'b', 'c']) {
      await storage.uploadObject(`${dir}${n}.bin`, Buffer.from(n), { contentType: 'application/octet-stream' });
    }
    expect((await storage.listObjects(dir)).sort()).toEqual([`${dir}a.bin`, `${dir}b.bin`, `${dir}c.bin`]);

    await storage.deleteObjects(await storage.listObjects(dir));
    expect(await storage.listObjects(dir)).toEqual([]);
    await storage.deleteObject(`${dir}a.bin`); // already gone: no throw
    expect(await storage.getObjectMetadata(`${dir}a.bin`)).toBeNull();
  });
});
