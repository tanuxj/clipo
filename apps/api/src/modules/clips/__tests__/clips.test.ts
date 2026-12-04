import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import request from 'supertest';
import type { ClipDto, Page } from '@clipo/shared-types';
import { getEnv } from '../../../config/env';
import { getSequelize } from '../../../database/sequelize';
import { S3StorageProvider } from '../../../integrations/storage/s3.storage';
import { clipKey } from '../../../integrations/storage/storage.keys';
import { buildTestApp, closeDb, createProject, fakeVideo, models, put, TestClient, uploadVideo, wsPath } from '../../../../test/helpers';

/**
 * Clips and renders, through the same HTTP surfaces the browser and the render worker use. The video is made READY
 * directly in the database (the pipeline has its own tests) with a 100 s transcript of 10 sentences and face data.
 */
const app = buildTestApp({ RENDERING_ENABLED: true, RENDER_MAX_CONCURRENT_PER_WORKSPACE: 3, PROCESSING_MAX_ATTEMPTS: 2 });
const storage = new S3StorageProvider(getEnv());
const TOKEN = process.env.INTERNAL_API_TOKEN!;
afterAll(closeDb);

const sql = <T extends object>(query: string, replacements: Record<string, unknown> = {}) => getSequelize().query<T>(query, { replacements, type: QueryTypes.SELECT });
const exec = (query: string, replacements: Record<string, unknown> = {}) => getSequelize().query(query, { replacements });
const render = (path: string, body: object = {}, token: string | null = TOKEN) => {
  const req = request(app).post(`/internal/v1/renders${path}`);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};

interface Ctx {
  owner: TestClient;
  projectId: string;
  videoId: string;
  highlightId: string;
}

/** Sentence i is spoken between i*10 and i*10+8.1 s: "Sentence i is about growth today." (6 words, 1.35 s each). */
const WORDS = Array.from({ length: 10 }, (_, i) =>
  `Sentence ${i} is about growth today.`.split(' ').map((t, j) => ({ t, s: i * 10 + j * 1.35, e: i * 10 + j * 1.35 + 1.2, c: 0.99 })),
);

async function ready(opts: { faces?: object[]; width?: number; height?: number } = {}): Promise<Ctx> {
  const owner = await TestClient.register(app);
  const project = await createProject(owner);
  const { video } = await uploadVideo(owner, project.id, fakeVideo(2_000));
  const ws = owner.workspaceId;
  await exec(`UPDATE source_videos SET processing_status = 'READY', processing_run = 1 WHERE id = :id`, { id: video.id });
  await exec(
    `INSERT INTO video_metadata (source_video_id, workspace_id, duration_seconds, container, width, height, rotation, has_audio, size_bytes)
     VALUES (:id, :ws, 100, 'mov,mp4', :w, :h, 0, true, 2000)`,
    { id: video.id, ws, w: opts.width ?? 1920, h: opts.height ?? 1080 },
  );
  const [t] = await sql<{ id: string }>(
    `INSERT INTO transcripts (workspace_id, source_video_id, run, provider, model, word_count, segment_count, duration_seconds)
     VALUES (:ws, :id, 1, 'elevenlabs', 'scribe_v2', 60, 10, 100) RETURNING id`,
    { id: video.id, ws },
  );
  for (const [i, words] of WORDS.entries()) {
    await exec(
      `INSERT INTO transcript_segments (transcript_id, idx, workspace_id, start_seconds, end_seconds, text, words)
       VALUES (:t, :i, :ws, :s, :e, :text, :words::jsonb)`,
      { t: t!.id, i, ws, s: words[0]!.s, e: words[5]!.e, text: words.map((w) => w.t).join(' '), words: JSON.stringify(words) },
    );
  }
  const faces = opts.faces ?? [{ x: 0.7, y: 0.2, w: 0.08, h: 0.2 }];
  const [scene] = await sql<{ id: string }>(
    `INSERT INTO scenes (workspace_id, source_video_id, run, idx, start_seconds, end_seconds) VALUES (:ws, :id, 1, 0, 0, 100) RETURNING id`,
    { id: video.id, ws },
  );
  for (const [i, ts] of [12, 25, 38].entries()) {
    await exec(
      `INSERT INTO video_frames (workspace_id, source_video_id, scene_id, run, idx, kind, timestamp_seconds, storage_key, width, height, size_bytes, sharpness, brightness, faces)
       VALUES (:ws, :id, :scene, 1, :i, 'SAMPLE', :ts, :key, 640, 360, 1000, 100, 120, :faces::jsonb)`,
      { ws, id: video.id, scene: scene!.id, i, ts, key: `test/${randomUUID()}.jpg`, faces: JSON.stringify(faces) },
    );
  }
  const [h] = await sql<{ id: string }>(
    `INSERT INTO highlight_candidates (workspace_id, source_video_id, run, rank, start_seconds, end_seconds, title, hook, summary, category, excerpt, score, dimensions)
     VALUES (:ws, :id, 1, 1, 10, 40, 'The growth point', 'hook', 'summary', 'educational', 'excerpt', 80, '[]'::jsonb) RETURNING id`,
    { id: video.id, ws },
  );
  return { owner, projectId: project.id, videoId: video.id, highlightId: h!.id };
}

const clipsPath = (c: Ctx, rest = '') => wsPath(c.owner, `/clips${rest}`);
async function make(c: Ctx, body: object = {}): Promise<ClipDto> {
  const res = await c.owner.post(clipsPath(c), { videoId: c.videoId, highlightId: c.highlightId, ...body });
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}
const fetchClip = async (c: Ctx, id: string): Promise<ClipDto> => (await c.owner.get(clipsPath(c, `/${id}`))).body.data;

/** The bytes a real worker would upload; only their size matters to the API. */
async function work(c: Ctx, id: string, workerId = 'w1') {
  const res = await render(`/${id}/start`, { workerId });
  expect(res.status).toBe(200);
  return res.body.data as { action: string; attempt: number; run: number; input: { uploadUrl: string; subtitles: string | null; durationSeconds: number; width: number; height: number; mode: string; centerX: number; inputUrl: string; startSeconds: number } };
}
async function upload(url: string, size = 5_000) {
  const body = Buffer.alloc(size, 7);
  expect((await put(url, body, { 'Content-Type': 'video/mp4' })).status).toBe(200);
  return size;
}
const result = (size: number, c: { width?: number; height?: number; durationSeconds?: number } = {}) => ({ sizeBytes: size, width: c.width ?? 1080, height: c.height ?? 1920, durationSeconds: c.durationSeconds ?? 30 });
const complete = (id: string, attempt: number, res: object, workerId = 'w1') => render(`/${id}/complete`, { workerId, attempt, result: res });
const fail = (id: string, attempt: number, retryable: boolean, workerId = 'w1') => render(`/${id}/fail`, { workerId, attempt, code: 'FFMPEG_FAILED', message: 'ffmpeg exited with an error', retryable });

describe('creating a clip', () => {
  it('turns a highlight into a queued render with captions from the transcript and a face-aware crop', async () => {
    const c = await ready();
    const clip = await make(c);
    expect(clip).toMatchObject({ title: 'The growth point', startSeconds: 10, endSeconds: 40, durationSeconds: 30, aspect: '9:16', fit: 'fill', status: 'QUEUED', highlightId: c.highlightId, output: null });
    expect(clip.cues.length).toBeGreaterThan(5);
    expect(clip.cues[0]!.start).toBeCloseTo(0, 1); // clip-relative, not source time
    expect(clip.cues.map((q) => q.text).join(' ')).toContain('Sentence 1 is about growth');
    expect(clip.cues.map((q) => q.text).join(' ')).not.toContain('Sentence 0 ');
    expect(clip.warnings).toEqual([]);
    const [spec] = await sql<{ render_spec: { mode: string; centerX: number } }>(`SELECT render_spec FROM clips WHERE id = :id`, { id: clip.id });
    expect(spec!.render_spec.mode).toBe('fill');
    expect(spec!.render_spec.centerX).toBeCloseTo(0.74, 1); // the face is at 0.7-0.78 of the width
    const [msg] = await sql<{ topic: string; payload: { jobId: string } }>(`SELECT topic, payload FROM outbox_events WHERE aggregate_id = :id`, { id: clip.id });
    expect(msg).toMatchObject({ topic: 'rendering', payload: { jobId: clip.id } });
  });

  it('accepts an explicit range, other shapes and caption settings', async () => {
    const c = await ready();
    const clip = await make(c, { highlightId: undefined, startSeconds: 30, endSeconds: 50, aspect: '1:1', title: 'My <b>clip</b>', captions: { enabled: true, preset: 'karaoke', position: 'middle' } });
    expect(clip).toMatchObject({ startSeconds: 30, endSeconds: 50, aspect: '1:1', captions: { preset: 'karaoke', position: 'middle' }, highlightId: null });
    expect(clip.title).toBe('My <b>clip</b>'); // stored as text; the UI renders it as text
  });

  it('says so when there is no face data or the faces are too far apart', async () => {
    const none = await ready({ faces: [] });
    expect((await make(none)).warnings).toEqual(['no_face_data']);
    const spread = await ready();
    await exec(`UPDATE video_frames SET faces = '[{"x":0.02,"y":0.2,"w":0.08,"h":0.2},{"x":0.9,"y":0.2,"w":0.08,"h":0.2}]'::jsonb WHERE source_video_id = :id`, { id: spread.videoId });
    const clip = await make(spread);
    expect(clip.warnings).toEqual(['faces_spread']);
    const [spec] = await sql<{ render_spec: { mode: string } }>(`SELECT render_spec FROM clips WHERE id = :id`, { id: clip.id });
    expect(spec!.render_spec.mode).toBe('blur');
  });

  it('can be saved as a draft without rendering', async () => {
    const c = await ready();
    const clip = await make(c, { render: false });
    expect(clip.status).toBe('DRAFT');
    expect(await sql(`SELECT 1 FROM outbox_events WHERE aggregate_id = :id`, { id: clip.id })).toHaveLength(0);
  });

  it('rejects bad ranges, unknown videos and highlights, and enforces roles and workspaces', async () => {
    const c = await ready();
    const bad = (body: object) => c.owner.post(clipsPath(c), { videoId: c.videoId, ...body });
    for (const range of [{ startSeconds: 10, endSeconds: 11 }, { startSeconds: 0, endSeconds: 200 }, { startSeconds: 50, endSeconds: 40 }, { startSeconds: 90, endSeconds: 120 }]) {
      const res = await bad(range);
      expect([res.status, res.body.error.code]).toEqual([422, 'INVALID_RANGE']);
    }
    expect((await bad({})).status).toBe(422);
    expect((await bad({ highlightId: randomUUID() })).status).toBe(404);
    expect((await c.owner.post(clipsPath(c), { videoId: randomUUID(), startSeconds: 0, endSeconds: 10 })).status).toBe(404);

    const stranger = await TestClient.register(app);
    expect((await stranger.post(clipsPath(c), { videoId: c.videoId, highlightId: c.highlightId })).status).toBe(404); // not a member: the workspace does not exist for them
    const clip = await make(c);
    const other = await TestClient.register(app);
    await createProject(other);
    expect((await other.get(wsPath(other, `/clips/${clip.id}`))).status).toBe(404);
    expect((await other.post(wsPath(other, `/clips`), { videoId: c.videoId, highlightId: c.highlightId })).status).toBe(404);
  });

  it('is refused when rendering is switched off', async () => {
    const off = buildTestApp({ RENDERING_ENABLED: false });
    const c = await ready();
    const owner = await TestClient.register(off);
    await createProject(owner);
    const res = await owner.post(wsPath(owner, '/clips'), { videoId: c.videoId, startSeconds: 0, endSeconds: 10 });
    expect([res.status, res.body.error.code]).toEqual([503, 'RENDERING_DISABLED']);
  });

  it('limits renders in progress per workspace', async () => {
    const c = await ready();
    for (let i = 0; i < 3; i++) await make(c);
    const res = await c.owner.post(clipsPath(c), { videoId: c.videoId, highlightId: c.highlightId });
    expect(res.status).toBe(429);
    expect((await make(c, { render: false })).status).toBe('DRAFT'); // drafts do not count
  });
});

describe('the render worker protocol', () => {
  it('needs the internal token', async () => {
    const c = await ready();
    const clip = await make(c);
    expect((await render(`/${clip.id}/start`, { workerId: 'w' }, null)).status).toBe(401);
    expect((await render(`/${clip.id}/start`, { workerId: 'w' }, 'wrong')).status).toBe(401);
  });

  it('hands the worker everything it needs and nothing it should not have', async () => {
    const c = await ready();
    const clip = await make(c);
    const started = await work(c, clip.id);
    expect(started.action).toBe('run');
    expect(started.attempt).toBe(1);
    expect(started.input).toMatchObject({ startSeconds: 10, durationSeconds: 30, width: 1080, height: 1920, mode: 'fill' });
    expect(started.input.inputUrl).toMatch(/^https?:\/\//);
    expect(started.input.subtitles).toContain('[V4+ Styles]');
    expect(started.input.subtitles).toContain('SENTENCE 1'); // the default preset is upper-case
    expect(JSON.stringify(started)).not.toContain('accessKey');
    expect((await fetchClip(c, clip.id)).status).toBe('PROCESSING');
    // A second delivery of the same message loses the atomic claim.
    expect((await render(`/${clip.id}/start`, { workerId: 'w2' })).body.data).toEqual({ action: 'skip', reason: 'in_progress' });
  });

  it('completes only after the file is verified, then serves it', async () => {
    const c = await ready();
    const clip = await make(c);
    const s = await work(c, clip.id);
    expect((await render(`/${clip.id}/progress`, { workerId: 'w1', attempt: 1, progress: 40 })).body.data).toEqual({ continue: true });
    expect((await fetchClip(c, clip.id)).progress).toBe(40);
    const size = await upload(s.input.uploadUrl);
    expect((await complete(clip.id, s.attempt, result(size))).body.data).toEqual({ status: 'completed' });
    const done = await fetchClip(c, clip.id);
    expect(done).toMatchObject({ status: 'COMPLETED', progress: 100, error: null, output: { sizeBytes: size, width: 1080, height: 1920, durationSeconds: 30 } });
    const key = clipKey(c.owner.workspaceId, c.projectId, c.videoId, clip.id, 1);
    expect(await storage.objectExists(key)).toBe(true);

    const dl = await c.owner.get(clipsPath(c, `/${clip.id}/download-url?inline=true`));
    expect(dl.status).toBe(200);
    const fetched = await fetch(dl.body.data.url);
    expect(fetched.status).toBe(200);
    expect((await fetched.arrayBuffer()).byteLength).toBe(size);
  });

  it('does not believe a worker that says it uploaded when it did not, or that reports the wrong shape', async () => {
    const c = await ready();
    const clip = await make(c);
    const s = await work(c, clip.id);
    // Nothing was uploaded.
    expect((await complete(clip.id, s.attempt, result(5000))).body.data).toEqual({ status: 'failed' });
    let now = await fetchClip(c, clip.id);
    expect(now.status).toBe('RETRYING');
    expect(now.output).toBeNull();
    expect(now.error?.code).toBe('RENDER_INVALID');
    // Second attempt uploads, but reports a size that is not what is stored.
    await exec(`UPDATE outbox_events SET available_at = now() WHERE aggregate_id = :id`, { id: clip.id });
    const s2 = await work(c, clip.id);
    expect(s2.attempt).toBe(2);
    await upload(s2.input.uploadUrl, 4000);
    expect((await complete(clip.id, s2.attempt, result(9999))).body.data).toEqual({ status: 'failed' });
    now = await fetchClip(c, clip.id);
    expect(now.status).toBe('FAILED'); // attempts used up (PROCESSING_MAX_ATTEMPTS = 2)
    expect(now.output).toBeNull();
    expect(await storage.listObjects(`workspaces/${c.owner.workspaceId}/projects/${c.projectId}/clips/`)).toHaveLength(0); // the unverified upload was removed
  });

  it('rejects a render whose picture size or length is not what was asked for', async () => {
    const c = await ready();
    const wrongSize = await make(c);
    const s = await work(c, wrongSize.id);
    const size = await upload(s.input.uploadUrl);
    await complete(wrongSize.id, s.attempt, result(size, { width: 1080, height: 1080 }));
    expect((await fetchClip(c, wrongSize.id)).status).toBe('RETRYING');

    const wrongLength = await make(c);
    const s2 = await work(c, wrongLength.id);
    const size2 = await upload(s2.input.uploadUrl);
    await complete(wrongLength.id, s2.attempt, result(size2, { durationSeconds: 12 }));
    expect((await fetchClip(c, wrongLength.id)).status).toBe('RETRYING');
    expect((await complete(wrongLength.id, 9, result(1))).status).toBe(409); // not the active attempt any more
  });

  it('retries transient failures and fails permanent ones with a reason', async () => {
    const c = await ready();
    const a = await make(c);
    const s = await work(c, a.id);
    expect((await fail(a.id, s.attempt, true)).body.data).toMatchObject({ retry: true });
    expect((await fetchClip(c, a.id)).status).toBe('RETRYING');
    const [ev] = await sql<{ available_at: Date }>(`SELECT available_at FROM outbox_events WHERE aggregate_id = :id ORDER BY created_at DESC LIMIT 1`, { id: a.id });
    expect(ev!.available_at.getTime()).toBeGreaterThan(Date.now() + 5_000); // a delayed message, so a restart cannot lose it

    const b = await make(c);
    const sb = await work(c, b.id);
    expect((await fail(b.id, sb.attempt, false)).body.data).toEqual({ retry: false });
    expect(await fetchClip(c, b.id)).toMatchObject({ status: 'FAILED', error: { code: 'FFMPEG_FAILED' } });
  });

  it('refuses results from a worker that no longer owns the render', async () => {
    const c = await ready();
    const clip = await make(c);
    const s = await work(c, clip.id);
    expect((await render(`/${clip.id}/progress`, { workerId: 'someone-else', attempt: s.attempt, progress: 10 })).body.data).toMatchObject({ continue: false });
    expect((await complete(clip.id, s.attempt, result(1), 'someone-else')).status).toBe(409);
    expect((await fail(clip.id, s.attempt, false, 'someone-else')).status).toBe(409);
  });
});

describe('re-rendering and cancelling', () => {
  async function completed(c: Ctx) {
    const clip = await make(c);
    const s = await work(c, clip.id);
    await complete(clip.id, s.attempt, result(await upload(s.input.uploadUrl, 6_000)));
    return clip;
  }

  it('keeps the old file until the new one is verified, then replaces it', async () => {
    const c = await ready();
    const clip = await completed(c);
    const key1 = clipKey(c.owner.workspaceId, c.projectId, c.videoId, clip.id, 1);
    const key2 = clipKey(c.owner.workspaceId, c.projectId, c.videoId, clip.id, 2);

    const again = (await c.owner.post(clipsPath(c, `/${clip.id}/render`))).body.data as ClipDto;
    expect(again.status).toBe('QUEUED');
    expect(again.output).not.toBeNull(); // still the verified one
    expect((await c.owner.post(clipsPath(c, `/${clip.id}/render`))).status).toBe(409); // already queued

    const s = await work(c, clip.id);
    expect(s.run).toBe(2);
    await fail(clip.id, s.attempt, false);
    const failed = await fetchClip(c, clip.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.output?.sizeBytes).toBe(6_000);
    expect((await c.owner.get(clipsPath(c, `/${clip.id}/download-url`))).status).toBe(200);
    expect(await storage.objectExists(key1)).toBe(true);

    await c.owner.post(clipsPath(c, `/${clip.id}/render`));
    const s3 = await work(c, clip.id);
    await complete(clip.id, s3.attempt, result(await upload(s3.input.uploadUrl, 7_000)));
    expect((await fetchClip(c, clip.id)).output?.sizeBytes).toBe(7_000);
    expect(await storage.objectExists(key1)).toBe(false);
    expect(await storage.objectExists(key2)).toBe(false); // run 2 failed and was cleaned
    expect(await storage.objectExists(clipKey(c.owner.workspaceId, c.projectId, c.videoId, clip.id, 3))).toBe(true);
  });

  it('cancels a queued render, and tells a running worker to stop', async () => {
    const c = await ready();
    const queued = await make(c);
    expect((await c.owner.post(clipsPath(c, `/${queued.id}/cancel`))).body.data.status).toBe('CANCELLED');
    expect((await render(`/${queued.id}/start`, { workerId: 'w' })).body.data).toEqual({ action: 'skip', reason: 'cancelled' });
    expect((await c.owner.post(clipsPath(c, `/${queued.id}/cancel`))).status).toBe(409);

    const running = await make(c);
    const s = await work(c, running.id);
    await c.owner.post(clipsPath(c, `/${running.id}/cancel`));
    expect((await render(`/${running.id}/progress`, { workerId: 'w1', attempt: s.attempt, progress: 50 })).body.data).toMatchObject({ continue: false });
    expect((await complete(running.id, s.attempt, result(1))).status).toBe(409);
  });

  it('cancelling a re-render puts the clip back to its finished state', async () => {
    const c = await ready();
    const clip = await completed(c);
    await c.owner.post(clipsPath(c, `/${clip.id}/render`));
    const back = (await c.owner.post(clipsPath(c, `/${clip.id}/cancel`))).body.data as ClipDto;
    expect(back.status).toBe('COMPLETED');
    expect(back.output?.sizeBytes).toBe(6_000);
  });

  it('recovers a render whose worker stopped heartbeating', async () => {
    const c = await ready();
    const clip = await make(c);
    await work(c, clip.id);
    await exec(`UPDATE clips SET heartbeat_at = now() - interval '1 hour' WHERE id = :id`, { id: clip.id });
    const { buildServices } = await import('../../../container');
    const services = buildServices(getEnv(), getSequelize(), models());
    expect((await services.clips.reconcileOnce()).stalled).toBeGreaterThanOrEqual(1);
    expect((await fetchClip(c, clip.id)).status).toBe('RETRYING');
  });
});

describe('editing captions and framing', () => {
  it('edits text without touching the speech provider and keeps the current file', async () => {
    const c = await ready();
    const clip = await make(c, { render: false });
    const cues = clip.cues.map((q, i) => ({ start: q.start, end: q.end, text: i === 0 ? 'A corrected opening line' : q.text }));
    const res = await c.owner.patch(clipsPath(c, `/${clip.id}`), { title: 'Better title', cues, captions: { enabled: true, preset: 'podcast', position: 'top' }, aspect: '16:9', fit: 'blur', centerX: 0.3 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ title: 'Better title', aspect: '16:9', fit: 'blur', centerX: 0.3, captions: { preset: 'podcast', position: 'top' } });
    expect(res.body.data.cues[0].text).toBe('A corrected opening line');
    expect(res.body.data.cues[0].words).toHaveLength(4);
    expect(await sql(`SELECT 1 FROM transcript_chunks WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });

  it('refuses overlapping or out-of-range caption lines and empty updates', async () => {
    const c = await ready();
    const clip = await make(c, { render: false });
    const patch = (body: object) => c.owner.patch(clipsPath(c, `/${clip.id}`), body);
    const overlap = await patch({ cues: [{ start: 0, end: 3, text: 'a' }, { start: 2, end: 5, text: 'b' }] });
    expect([overlap.status, overlap.body.error.code]).toEqual([422, 'INVALID_CAPTIONS']);
    expect((await patch({ cues: [{ start: 0, end: 99, text: 'a' }] })).status).toBe(422);
    expect((await patch({})).status).toBe(422);
    expect((await patch({ centerX: 2 })).status).toBe(422);
    expect((await patch({ startSeconds: 0 })).status).toBe(422 /* the range is not editable here; unknown keys are ignored, nothing left to change */);
  });

  it('only editors can change a clip', async () => {
    const c = await ready();
    const clip = await make(c, { render: false });
    const viewer = await TestClient.register(app);
    await exec(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (:w, :u, 'VIEWER')`, { w: c.owner.workspaceId, u: viewer.session!.user.id });
    expect((await viewer.get(clipsPath(c, `/${clip.id}`))).status).toBe(200);
    expect((await viewer.patch(clipsPath(c, `/${clip.id}`), { title: 'x' })).status).toBe(403);
    expect((await viewer.post(clipsPath(c, `/${clip.id}/render`))).status).toBe(403);
    expect((await viewer.delete(clipsPath(c, `/${clip.id}`))).status).toBe(403);
  });

  it('exports SRT and VTT', async () => {
    const c = await ready();
    const clip = await make(c, { render: false });
    const srt = await c.owner.get(clipsPath(c, `/${clip.id}/captions/export?format=srt`));
    expect(srt.status).toBe(200);
    expect(srt.headers['content-disposition']).toContain('.srt');
    expect(srt.text).toMatch(/^1\n00:00:00,\d{3} --> /);
    const vtt = await c.owner.get(clipsPath(c, `/${clip.id}/captions/export?format=vtt`));
    expect(vtt.text.startsWith('WEBVTT')).toBe(true);
    await exec(`UPDATE clips SET cues = '[]'::jsonb WHERE id = :id`, { id: clip.id });
    expect((await c.owner.get(clipsPath(c, `/${clip.id}/captions/export`))).status).toBe(404);
  });
});

describe('listing and deleting', () => {
  it('lists the workspace clips newest first, filtered by video', async () => {
    const c = await ready();
    const other = await ready();
    const a = await make(c, { render: false });
    const b = await make(c, { render: false });
    await make(other, { render: false });
    const page = (await c.owner.get(clipsPath(c, `?videoId=${c.videoId}`))).body.data as Page<ClipDto>;
    expect(page.total).toBe(2);
    expect(page.items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(((await c.owner.get(clipsPath(c, `?page=1&pageSize=1`))).body.data as Page<ClipDto>).items).toHaveLength(1);
    expect((await c.owner.get(clipsPath(c, `?projectId=${randomUUID()}`))).body.data.total).toBe(0);
  });

  it('deleting a clip removes its files and row; deleting the video removes its clips files', async () => {
    const c = await ready();
    const clip = await make(c);
    const s = await work(c, clip.id);
    await complete(clip.id, s.attempt, result(await upload(s.input.uploadUrl)));
    const key = clipKey(c.owner.workspaceId, c.projectId, c.videoId, clip.id, 1);
    expect(await storage.objectExists(key)).toBe(true);
    expect((await c.owner.delete(clipsPath(c, `/${clip.id}`))).status).toBe(204);
    expect(await storage.objectExists(key)).toBe(false);
    expect((await c.owner.get(clipsPath(c, `/${clip.id}`))).status).toBe(404);

    const second = await make(c);
    const s2 = await work(c, second.id);
    await complete(second.id, s2.attempt, result(await upload(s2.input.uploadUrl)));
    const key2 = clipKey(c.owner.workspaceId, c.projectId, c.videoId, second.id, 1);
    expect(await storage.objectExists(key2)).toBe(true);
    expect((await c.owner.delete(wsPath(c.owner, `/videos/${c.videoId}`))).status).toBe(204);
    expect(await storage.objectExists(key2)).toBe(false);
    expect(await sql(`SELECT 1 FROM clips WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });
});
