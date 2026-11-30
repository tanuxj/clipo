import type { UploadSessionDto, UploadUrlsDto, WorkspaceRole } from '@clipo/shared-types';
import { QueryTypes } from 'sequelize';
import { getEnv } from '../../../config/env';
import { getSequelize } from '../../../database/sequelize';
import { S3StorageProvider } from '../../../integrations/storage/s3.storage';
import {
  buildTestApp,
  closeDb,
  createProject,
  fakeVideo,
  initUpload,
  MiB,
  models,
  put,
  sendBytes,
  TestClient,
  uploadVideo,
  wsPath,
} from '../../../../test/helpers';
import { planUpload } from '../uploads.service';
import { matchesVideoSignature } from '../file-signature';
import { UploadCleanupService } from '../upload-cleanup.service';
import { UploadLifecycle } from '../upload-lifecycle';
import { VideosRepository } from '../../videos/videos.repository';

const app = buildTestApp();
const env = getEnv();
const storage = new S3StorageProvider(env);
afterAll(closeDb);

const sql = (query: string, replacements: Record<string, unknown> = {}) =>
  getSequelize().query<Record<string, unknown>>(query, { replacements, type: QueryTypes.SELECT });

async function setup() {
  const client = await TestClient.register(app);
  const project = await createProject(client);
  return { client, projectId: project.id };
}

async function team(roles: WorkspaceRole[]) {
  const owner = await TestClient.register(app, { name: 'Owner' });
  const project = await createProject(owner);
  const members: TestClient[] = [];
  for (const role of roles) {
    const c = await TestClient.register(app, { name: role });
    await models().WorkspaceMember.create({ workspaceId: owner.workspaceId, userId: c.user.id, role });
    c.session = { ...c.session!, workspaces: [{ ...c.session!.workspaces[0]!, id: owner.workspaceId }] };
    members.push(c);
  }
  return { owner, projectId: project.id, members };
}

describe('upload planning (pure)', () => {
  const cfg = { UPLOAD_MULTIPART_THRESHOLD_BYTES: 100 * MiB, UPLOAD_PART_SIZE_BYTES: 16 * MiB };

  it('uses a single PUT at or below the threshold and multipart above it', () => {
    expect(planUpload(100 * MiB, cfg).mode).toBe('SINGLE');
    expect(planUpload(100 * MiB + 1, cfg)).toMatchObject({ mode: 'MULTIPART', partSize: 16 * MiB, partCount: 7 });
  });

  it('grows the part size so huge files never exceed the provider part limit', () => {
    const plan = planUpload(5 * 1024 ** 4, cfg); // 5 TiB
    expect(plan.partCount).toBeLessThanOrEqual(10_000);
    expect(plan.partSize! % MiB).toBe(0);
  });
});

describe('file signatures (pure)', () => {
  it('recognises MP4-family and Matroska/WebM, and rejects everything else', () => {
    expect(matchesVideoSignature('mp4', fakeVideo(64))).toBe(true);
    expect(matchesVideoSignature('mov', fakeVideo(64))).toBe(true);
    expect(matchesVideoSignature('mkv', fakeVideo(64, 'mkv'))).toBe(true);
    expect(matchesVideoSignature('webm', fakeVideo(64, 'mkv'))).toBe(true);
    expect(matchesVideoSignature('mp4', fakeVideo(64, 'mkv'))).toBe(false); // wrong container for the extension
    expect(matchesVideoSignature('mkv', fakeVideo(64))).toBe(false);
    expect(matchesVideoSignature('mp4', Buffer.from('<html>not a video at all</html>'))).toBe(false);
    expect(matchesVideoSignature('mp4', Buffer.alloc(4))).toBe(false);
  });
});

describe('single-PUT upload', () => {
  it('goes init -> signed PUT -> complete and only then marks the video UPLOADED', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(300_000);

    const init = await initUpload(client, projectId, buffer, 'Interview.MP4');
    expect(init.status).toBe(201);
    const session = init.body.data as UploadSessionDto;
    expect(session).toMatchObject({ mode: 'SINGLE', status: 'INITIATED', partSize: null, contentType: 'video/mp4' });

    // Before the bytes exist the video is not usable.
    const pending = await client.get(wsPath(client, `/videos/${session.videoId}`));
    expect(pending.body.data.status).toBe('UPLOADING');
    expect((await client.get(wsPath(client, `/videos/${session.videoId}/download-url`))).status).toBe(409);

    await sendBytes(client, session, buffer);
    const done = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({
      id: session.videoId,
      status: 'UPLOADED',
      fileName: 'Interview.MP4',
      sizeBytes: 300_000,
      projectId,
    });
    expect(done.body.data.uploadedAt).toBeTruthy();

    // The object really is in storage, under the documented key layout.
    const key = `workspaces/${client.workspaceId}/projects/${projectId}/originals/${session.videoId}.mp4`;
    expect((await storage.getObjectMetadata(key))!.size).toBe(300_000);
    const stored = (await sql('SELECT storage_key FROM source_videos WHERE id = :id', { id: session.videoId }))[0]!;
    expect(stored.storage_key).toBe(key);
  });

  it('serves the video back through a short-lived signed URL', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(50_000);
    const { video } = await uploadVideo(client, projectId, buffer);

    const res = await client.get(wsPath(client, `/videos/${video.id}/download-url?inline=true`));
    expect(res.status).toBe(200);
    expect(res.body.data.expiresInSeconds).toBeGreaterThan(0);
    const fetched = await fetch(res.body.data.url as string);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(buffer)).toBe(true);
    expect(fetched.headers.get('content-disposition')).toContain('inline');
  });

  it('is idempotent: completing twice returns the same video', async () => {
    const { client, projectId } = await setup();
    const { session, video } = await uploadVideo(client, projectId, fakeVideo(10_000));
    const again = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(video.id);
  });

  it('keeps the upload retryable if complete is called before the bytes arrive', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(10_000);
    const session = (await initUpload(client, projectId, buffer)).body.data as UploadSessionDto;

    const early = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('UPLOAD_NOT_FOUND');
    expect((await client.get(wsPath(client, `/uploads/${session.uploadId}`))).body.data.status).toBe('INITIATED');

    await sendBytes(client, session, buffer);
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`))).status).toBe(200);
  });

  it('survives two simultaneous complete calls: exactly one finalizes, none crash', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(20_000);
    const session = (await initUpload(client, projectId, buffer)).body.data as UploadSessionDto;
    await sendBytes(client, session, buffer);

    const path = wsPath(client, `/uploads/${session.uploadId}/complete`);
    const results = await Promise.all([client.post(path), client.post(path), client.post(path)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.every((s) => s === 200 || s === 409)).toBe(true);
    expect(statuses).toContain(200);

    const video = await client.get(wsPath(client, `/videos/${session.videoId}`));
    expect(video.body.data.status).toBe('UPLOADED');
  });
});

describe('multipart upload', () => {
  it('uploads parts out of order, completes, and assembles the exact bytes', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(12 * MiB); // threshold is 6 MiB and parts are 5 MiB in tests
    const init = await initUpload(client, projectId, buffer, 'long.mp4');
    const session = init.body.data as UploadSessionDto;
    expect(session).toMatchObject({ mode: 'MULTIPART', partSize: 5 * MiB, partCount: 3 });

    await sendBytes(client, session, buffer); // sends parts 3, 2, 1
    const done = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
    expect(done.status).toBe(200);
    expect(done.body.data.status).toBe('UPLOADED');

    const url = (await client.get(wsPath(client, `/videos/${session.videoId}/download-url`))).body.data.url as string;
    const fetched = Buffer.from(await (await fetch(url)).arrayBuffer());
    expect(fetched.length).toBe(buffer.length);
    expect(fetched.equals(buffer)).toBe(true);
  });

  it('can be resumed: the server reports which parts already exist', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(12 * MiB);
    const session = (await initUpload(client, projectId, buffer)).body.data as UploadSessionDto;
    const uploadPath = (rest: string) => wsPath(client, `/uploads/${session.uploadId}${rest}`);

    // "Connection drops" after part 1.
    const first = (await client.post(uploadPath('/urls'), { partNumbers: [1] })).body.data as UploadUrlsDto;
    await put(first.parts![0]!.url, buffer.subarray(0, 5 * MiB));

    // A fresh page load asks what is already there.
    const status = (await client.get(uploadPath(''))).body.data as UploadSessionDto;
    expect(status.uploadedParts).toEqual([{ partNumber: 1, size: 5 * MiB }]);

    // Early complete is refused with the missing parts named, and stays retryable.
    const early = await client.post(uploadPath('/complete'));
    expect(early.status).toBe(422);
    expect(early.body.error.code).toBe('UPLOAD_INCOMPLETE');
    expect(early.body.error.message).toContain('2, 3');

    // Resume with only the missing parts.
    const rest = (await client.post(uploadPath('/urls'), { partNumbers: [2, 3] })).body.data as UploadUrlsDto;
    for (const part of rest.parts!) {
      const start = (part.partNumber - 1) * 5 * MiB;
      await put(part.url, buffer.subarray(start, Math.min(start + 5 * MiB, buffer.length)));
    }
    expect((await client.post(uploadPath('/complete'))).status).toBe(200);
  });

  it('rejects part numbers outside the plan and requires them in multipart mode', async () => {
    const { client, projectId } = await setup();
    const session = (await initUpload(client, projectId, fakeVideo(12 * MiB))).body.data as UploadSessionDto;
    const urls = wsPath(client, `/uploads/${session.uploadId}/urls`);
    expect((await client.post(urls, { partNumbers: [4] })).status).toBe(422);
    expect((await client.post(urls, { partNumbers: [0] })).status).toBe(422);
    expect((await client.post(urls, {})).status).toBe(422);
    await client.post(wsPath(client, `/uploads/${session.uploadId}/abort`));
  });

  it('refuses a part of the wrong size before assembling anything', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(12 * MiB);
    const session = (await initUpload(client, projectId, buffer)).body.data as UploadSessionDto;
    const urls = (
      await client.post(wsPath(client, `/uploads/${session.uploadId}/urls`), { partNumbers: [1, 2, 3] })
    ).body.data as UploadUrlsDto;
    // Part 1 must be 5 MiB; send 6 MiB instead.
    await put(urls.parts![0]!.url, Buffer.alloc(6 * MiB));
    await put(urls.parts![1]!.url, buffer.subarray(5 * MiB, 10 * MiB));
    await put(urls.parts![2]!.url, buffer.subarray(10 * MiB));

    const res = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/Part 1 has the wrong size/);
    expect((await client.get(wsPath(client, `/videos/${session.videoId}`))).body.data.status).toBe('UPLOADING');
  });
});

describe('verification on completion', () => {
  it('rejects and deletes a file whose size differs from what was declared', async () => {
    const { client, projectId } = await setup();
    const declared = fakeVideo(10_000);
    const session = (await initUpload(client, projectId, declared)).body.data as UploadSessionDto;
    await sendBytes(client, session, fakeVideo(9_000)); // fewer bytes than declared

    const res = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UPLOAD_REJECTED');

    const video = (await client.get(wsPath(client, `/videos/${session.videoId}`))).body.data;
    expect(video.status).toBe('FAILED');
    expect(video.errorMessage).toMatch(/size/i);
    const key = `workspaces/${client.workspaceId}/projects/${projectId}/originals/${session.videoId}.mp4`;
    expect(await storage.objectExists(key)).toBe(false);
    // Terminal: it cannot be completed again.
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`))).status).toBe(409);
  });

  it('rejects and deletes a file that is not really a video, whatever its name says', async () => {
    const { client, projectId } = await setup();
    const fake = Buffer.from('<html>' + 'x'.repeat(5_000) + '</html>');
    const session = (await initUpload(client, projectId, fake, 'totally-a-video.mp4')).body.data as UploadSessionDto;
    await sendBytes(client, session, fake);

    const res = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UPLOAD_REJECTED');
    expect(res.body.error.message).toMatch(/not a valid \.mp4/);
    const key = `workspaces/${client.workspaceId}/projects/${projectId}/originals/${session.videoId}.mp4`;
    expect(await storage.objectExists(key)).toBe(false);
  });

  it('rejects a Matroska file uploaded under an .mp4 name', async () => {
    const { client, projectId } = await setup();
    const mkv = fakeVideo(5_000, 'mkv');
    const session = (await initUpload(client, projectId, mkv, 'renamed.mp4')).body.data as UploadSessionDto;
    await sendBytes(client, session, mkv);
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`))).status).toBe(422);
  });

  it('accepts a genuine .mkv', async () => {
    const { client, projectId } = await setup();
    const { video } = await uploadVideo(client, projectId, fakeVideo(5_000, 'mkv'), 'talk.mkv');
    expect(video).toMatchObject({ status: 'UPLOADED', contentType: 'video/x-matroska' });
  });
});

describe('init validation', () => {
  it('refuses unsupported types, bad content types, empty and oversized files', async () => {
    const { client, projectId } = await setup();
    const small = fakeVideo(2_000);

    const exe = await initUpload(client, projectId, small, 'malware.exe');
    expect(exe.status).toBe(422);
    expect(exe.body.error.code).toBe('UNSUPPORTED_FILE_TYPE');
    expect((await initUpload(client, projectId, small, 'noextension')).status).toBe(422);
    expect((await initUpload(client, projectId, small, 'x.mp4', { contentType: 'text/html' })).status).toBe(422);
    expect((await initUpload(client, projectId, small, 'x.mp4', { contentType: 'video/mp4' })).status).toBe(201);
    expect((await initUpload(client, projectId, small, 'x.mp4', { contentType: '' })).status).toBe(201);

    const tiny = await client.post(wsPath(client, '/uploads'), { projectId, fileName: 'a.mp4', sizeBytes: 3 });
    expect(tiny.body.error.code).toBe('FILE_TOO_SMALL');

    const huge = await client.post(wsPath(client, '/uploads'), {
      projectId,
      fileName: 'big.mp4',
      sizeBytes: env.UPLOAD_MAX_BYTES + 1,
    });
    expect(huge.status).toBe(413);
    expect(huge.body.error.code).toBe('FILE_TOO_LARGE');

    expect((await client.post(wsPath(client, '/uploads'), { projectId, fileName: 'a.mp4', sizeBytes: 1.5 })).status).toBe(422);
    expect((await client.post(wsPath(client, '/uploads'), { projectId, fileName: 'a.mp4', sizeBytes: -5 })).status).toBe(422);
  });

  it('uses the server-chosen key and a cleaned display name, never the raw client file name', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(2_000);
    const res = await initUpload(client, projectId, buffer, '../../../etc/passwd\u0000/evil.mp4');
    expect(res.status).toBe(201);
    expect(res.body.data.fileName).toBe('evil.mp4');
    const [row] = await sql('SELECT storage_key FROM source_videos WHERE id = :id', { id: res.body.data.videoId });
    expect(row!.storage_key).toMatch(
      new RegExp(`^workspaces/${client.workspaceId}/projects/${projectId}/originals/[0-9a-f-]{36}\\.mp4$`),
    );
  });

  it('caps concurrent in-progress uploads per workspace', async () => {
    const { client, projectId } = await setup();
    const sessions: UploadSessionDto[] = [];
    for (let i = 0; i < env.UPLOAD_MAX_ACTIVE_PER_WORKSPACE; i++) {
      sessions.push((await initUpload(client, projectId, fakeVideo(2_000))).body.data);
    }
    const over = await initUpload(client, projectId, fakeVideo(2_000));
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe('TOO_MANY_UPLOADS');

    // Cancelling one frees a slot.
    await client.post(wsPath(client, `/uploads/${sessions[0]!.uploadId}/abort`));
    expect((await initUpload(client, projectId, fakeVideo(2_000))).status).toBe(201);
  });
});

describe('abort', () => {
  it('cancels a multipart upload, frees the provider-side parts and blocks further use', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(12 * MiB);
    const session = (await initUpload(client, projectId, buffer)).body.data as UploadSessionDto;
    const first = (await client.post(wsPath(client, `/uploads/${session.uploadId}/urls`), { partNumbers: [1] }))
      .body.data as UploadUrlsDto;
    await put(first.parts![0]!.url, buffer.subarray(0, 5 * MiB));

    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/abort`))).status).toBe(204);
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/abort`))).status).toBe(204); // idempotent

    const [row] = await sql('SELECT storage_upload_id FROM video_uploads WHERE id = :id', { id: session.uploadId });
    const key = `workspaces/${client.workspaceId}/projects/${projectId}/originals/${session.videoId}.mp4`;
    await expect(storage.listParts(key, row!.storage_upload_id as string)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const video = (await client.get(wsPath(client, `/videos/${session.videoId}`))).body.data;
    expect(video.status).toBe('CANCELLED');
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/urls`), { partNumbers: [2] })).status).toBe(409);
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`))).status).toBe(409);
  });

  it('refuses to abort a completed upload', async () => {
    const { client, projectId } = await setup();
    const { session } = await uploadVideo(client, projectId, fakeVideo(5_000));
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/abort`))).status).toBe(409);
  });
});

describe('listing and deleting videos', () => {
  it('lists, filters by project/status/name, and paginates', async () => {
    const { client, projectId } = await setup();
    const other = await createProject(client, 'Other');
    await uploadVideo(client, projectId, fakeVideo(3_000), 'keynote.mp4');
    await uploadVideo(client, projectId, fakeVideo(3_000), 'q&a_session.mp4');
    await uploadVideo(client, other.id, fakeVideo(3_000), 'elsewhere.mp4');

    const all = (await client.get(wsPath(client, '/videos'))).body.data;
    expect(all.total).toBe(3);
    expect(all.items[0]).toHaveProperty('projectName');

    const inProject = (await client.get(wsPath(client, `/videos?projectId=${projectId}`))).body.data;
    expect(inProject.total).toBe(2);
    const byName = (await client.get(wsPath(client, '/videos?q=keynote'))).body.data;
    expect(byName.items.map((v: { fileName: string }) => v.fileName)).toEqual(['keynote.mp4']);
    const underscore = (await client.get(wsPath(client, '/videos?q=_'))).body.data;
    expect(underscore.items.map((v: { fileName: string }) => v.fileName)).toEqual(['q&a_session.mp4']);
    expect((await client.get(wsPath(client, '/videos?pageSize=2&page=2'))).body.data.items).toHaveLength(1);
    expect((await client.get(wsPath(client, '/videos?status=UPLOADING'))).body.data.total).toBe(0);
    expect((await client.get(wsPath(client, '/videos?status=bogus'))).status).toBe(422);
  });

  it('deletes a video and its stored object', async () => {
    const { client, projectId } = await setup();
    const { video } = await uploadVideo(client, projectId, fakeVideo(5_000));
    const key = `workspaces/${client.workspaceId}/projects/${projectId}/originals/${video.id}.mp4`;
    expect(await storage.objectExists(key)).toBe(true);

    expect((await client.delete(wsPath(client, `/videos/${video.id}`))).status).toBe(204);
    expect(await storage.objectExists(key)).toBe(false);
    expect((await client.get(wsPath(client, `/videos/${video.id}`))).status).toBe(404);
  });

  it('deleting an in-progress video also cancels its upload', async () => {
    const { client, projectId } = await setup();
    const session = (await initUpload(client, projectId, fakeVideo(12 * MiB))).body.data as UploadSessionDto;
    expect((await client.delete(wsPath(client, `/videos/${session.videoId}`))).status).toBe(204);
    expect((await client.get(wsPath(client, `/uploads/${session.uploadId}`))).status).toBe(404); // row cascaded
  });
});

describe('expiry and cleanup', () => {
  const cleanup = () => {
    const videos = new VideosRepository(models(), getSequelize());
    return new UploadCleanupService(videos, new UploadLifecycle(videos, storage));
  };

  it('stops serving URLs for an expired session, and cleanup cancels it and frees the parts', async () => {
    const { client, projectId } = await setup();
    const buffer = fakeVideo(12 * MiB);
    const session = (await initUpload(client, projectId, buffer)).body.data as UploadSessionDto;
    const first = (await client.post(wsPath(client, `/uploads/${session.uploadId}/urls`), { partNumbers: [1] }))
      .body.data as UploadUrlsDto;
    await put(first.parts![0]!.url, buffer.subarray(0, 5 * MiB));

    await sql("UPDATE video_uploads SET expires_at = now() - interval '1 minute' WHERE id = :id", { id: session.uploadId });

    const urls = await client.post(wsPath(client, `/uploads/${session.uploadId}/urls`), { partNumbers: [2] });
    expect(urls.status).toBe(410);
    expect(urls.body.error.code).toBe('UPLOAD_EXPIRED');
    expect((await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`))).status).toBe(410);

    const result = await cleanup().runOnce();
    expect(result.expired).toBeGreaterThanOrEqual(1);

    const [row] = await sql('SELECT status, storage_upload_id FROM video_uploads WHERE id = :id', { id: session.uploadId });
    expect(row!.status).toBe('ABORTED');
    const key = `workspaces/${client.workspaceId}/projects/${projectId}/originals/${session.videoId}.mp4`;
    await expect(storage.listParts(key, row!.storage_upload_id as string)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const video = (await client.get(wsPath(client, `/videos/${session.videoId}`))).body.data;
    expect(video.status).toBe('CANCELLED');
    expect(video.errorMessage).toMatch(/expired/i);
  });

  it('does not touch live or finished uploads', async () => {
    const { client, projectId } = await setup();
    const live = (await initUpload(client, projectId, fakeVideo(2_000))).body.data as UploadSessionDto;
    const { session: done } = await uploadVideo(client, projectId, fakeVideo(2_000));
    await cleanup().runOnce();
    const status = async (id: string) => (await sql('SELECT status FROM video_uploads WHERE id = :id', { id }))[0]!.status;
    expect(await status(live.uploadId)).toBe('INITIATED');
    expect(await status(done.uploadId)).toBe('COMPLETED');
  });

  it('recovers an upload stuck in FINALIZING after a crash', async () => {
    const { client, projectId } = await setup();
    const session = (await initUpload(client, projectId, fakeVideo(2_000))).body.data as UploadSessionDto;
    await sql("UPDATE video_uploads SET status = 'FINALIZING', updated_at = now() - interval '1 hour' WHERE id = :id", {
      id: session.uploadId,
    });
    const result = await cleanup().runOnce();
    expect(result.recovered).toBeGreaterThanOrEqual(1);
    expect((await client.get(wsPath(client, `/uploads/${session.uploadId}`))).body.data.status).toBe('INITIATED');
  });
});

describe('tenant isolation and permissions', () => {
  it("never lets another workspace see or drive someone else's upload or video", async () => {
    const a = await setup();
    const b = await setup();
    const buffer = fakeVideo(12 * MiB);
    const session = (await initUpload(a.client, a.projectId, buffer)).body.data as UploadSessionDto;
    const { video } = await uploadVideo(a.client, a.projectId, fakeVideo(5_000));

    // B addresses A's workspace id directly.
    const aws = a.client.workspaceId;
    for (const res of [
      await b.client.get(`/workspaces/${aws}/uploads/${session.uploadId}`),
      await b.client.post(`/workspaces/${aws}/uploads/${session.uploadId}/urls`, { partNumbers: [1] }),
      await b.client.post(`/workspaces/${aws}/uploads/${session.uploadId}/complete`),
      await b.client.post(`/workspaces/${aws}/uploads/${session.uploadId}/abort`),
      await b.client.get(`/workspaces/${aws}/videos`),
      await b.client.get(`/workspaces/${aws}/videos/${video.id}`),
      await b.client.get(`/workspaces/${aws}/videos/${video.id}/download-url`),
      await b.client.delete(`/workspaces/${aws}/videos/${video.id}`),
    ]) {
      expect(res.status).toBe(404);
    }

    // B uses their OWN workspace id with A's ids: still nothing.
    for (const res of [
      await b.client.get(wsPath(b.client, `/uploads/${session.uploadId}`)),
      await b.client.post(wsPath(b.client, `/uploads/${session.uploadId}/urls`), { partNumbers: [1] }),
      await b.client.post(wsPath(b.client, `/uploads/${session.uploadId}/abort`)),
      await b.client.get(wsPath(b.client, `/videos/${video.id}`)),
      await b.client.get(wsPath(b.client, `/videos/${video.id}/download-url`)),
      await b.client.delete(wsPath(b.client, `/videos/${video.id}`)),
    ]) {
      expect(res.status).toBe(404);
    }

    // B cannot attach an upload to A's project, from either workspace.
    expect((await initUpload(b.client, a.projectId, fakeVideo(2_000))).status).toBe(404);
    const viaA = await b.client.post(`/workspaces/${aws}/uploads`, {
      projectId: a.projectId,
      fileName: 'x.mp4',
      sizeBytes: 2_000,
    });
    expect(viaA.status).toBe(404);

    expect((await b.client.get(wsPath(b.client, '/videos'))).body.data.total).toBe(0);
    // A's data is untouched.
    expect((await a.client.get(wsPath(a.client, `/videos/${video.id}`))).body.data.status).toBe('UPLOADED');
    expect((await a.client.get(wsPath(a.client, `/uploads/${session.uploadId}`))).body.data.status).toBe('INITIATED');
  });

  it('lets viewers watch but not upload or delete; editors can upload', async () => {
    const { owner, projectId, members } = await team(['VIEWER', 'EDITOR']);
    const [viewer, editor] = members as [TestClient, TestClient];
    const { video } = await uploadVideo(owner, projectId, fakeVideo(5_000));

    expect((await viewer.get(wsPath(viewer, '/videos'))).body.data.total).toBe(1);
    expect((await viewer.get(wsPath(viewer, `/videos/${video.id}/download-url`))).status).toBe(200);
    expect((await initUpload(viewer, projectId, fakeVideo(2_000))).status).toBe(403);
    expect((await viewer.get(wsPath(viewer, '/uploads'))).status).toBe(403);
    expect((await viewer.delete(wsPath(viewer, `/videos/${video.id}`))).status).toBe(403);

    const { video: mine } = await uploadVideo(editor, projectId, fakeVideo(5_000));
    expect(mine.status).toBe('UPLOADED');
    expect((await editor.delete(wsPath(editor, `/videos/${mine.id}`))).status).toBe(204);
  });

  it('lists only in-progress uploads, scoped to the workspace', async () => {
    const a = await setup();
    const b = await setup();
    const live = (await initUpload(a.client, a.projectId, fakeVideo(2_000))).body.data as UploadSessionDto;
    await uploadVideo(a.client, a.projectId, fakeVideo(2_000));

    const active = (await a.client.get(wsPath(a.client, '/uploads'))).body.data as UploadSessionDto[];
    expect(active.map((u) => u.uploadId)).toEqual([live.uploadId]);
    expect((await b.client.get(wsPath(b.client, '/uploads'))).body.data).toEqual([]);
  });
});
