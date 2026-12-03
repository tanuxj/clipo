import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import request from 'supertest';
import type { VideoProcessingDto, WorkspaceRole } from '@clipo/shared-types';
import { getEnv } from '../../../config/env';
import { getSequelize } from '../../../database/sequelize';
import { S3StorageProvider } from '../../../integrations/storage/s3.storage';
import {
  buildTestApp,
  closeDb,
  createProject,
  fakeVideo,
  models,
  put,
  TestClient,
  uploadVideo,
  wsPath,
} from '../../../../test/helpers';

const app = buildTestApp();
const storage = new S3StorageProvider(getEnv());
const TOKEN = process.env.INTERNAL_API_TOKEN!;
afterAll(closeDb);

const sql = <T extends object>(query: string, replacements: Record<string, unknown> = {}) =>
  getSequelize().query<T>(query, { replacements, type: QueryTypes.SELECT });

// ---- a stand-in for the Python worker: speaks the internal protocol and nothing else ----

const worker = (path: string, body: object, token: string | null = TOKEN) => {
  const req = request(app).post(`/internal/v1/jobs${path}`);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};

const PROBE = {
  durationSeconds: 125.5,
  container: 'mov,mp4,m4a,3gp,3g2,mj2',
  width: 1280,
  height: 720,
  frameRate: 30,
  bitrate: 1_200_000,
  rotation: 0,
  videoCodec: 'h264',
  audioCodec: 'aac',
  audioChannels: 2,
  audioSampleRate: 48_000,
  hasAudio: true,
  sizeBytes: 2_000,
  streams: [{ index: 0, codec_type: 'video' }],
};

interface Ctx {
  owner: TestClient;
  projectId: string;
  videoId: string;
  jobId: string;
}

/** An uploaded video with its first job queued, exactly as a real upload completion leaves it. */
async function uploaded(plan: string | null = 'pro'): Promise<Ctx> {
  const owner = await TestClient.register(app);
  const project = await createProject(owner);
  if (plan && plan !== 'pro') {
    await sql(`UPDATE subscriptions SET plan_id = (SELECT id FROM plans WHERE code = :plan) WHERE workspace_id = :id`, {
      plan,
      id: owner.workspaceId,
    });
  }
  const { video } = await uploadVideo(owner, project.id, fakeVideo(2_000));
  const [job] = await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = 'metadata'`, { id: video.id });
  return { owner, projectId: project.id, videoId: video.id, jobId: job!.id };
}

const status = async (c: Ctx): Promise<VideoProcessingDto> => {
  const res = await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/processing`));
  expect(res.status).toBe(200);
  return res.body.data;
};

const outbox = (jobId: string) =>
  sql<{ topic: string; status: string; available_at: Date; payload: { jobId: string } }>(
    `SELECT topic, status, available_at, payload FROM outbox_events WHERE aggregate_id = :jobId ORDER BY created_at`,
    { jobId },
  );

/** Runs a stage's start call and returns the attempt number to fence later calls with. */
async function start(jobId: string, workerId = 'w1') {
  const res = await worker(`/${jobId}/start`, { workerId });
  expect(res.status).toBe(200);
  return res.body.data;
}

async function finishMetadata(c: Ctx, probe: object = PROBE, alreadyStarted?: { attempt: number }) {
  const started = alreadyStarted ?? (await start(c.jobId));
  const res = await worker(`/${c.jobId}/complete`, { workerId: 'w1', attempt: started.attempt, result: probe });
  expect({ status: res.status, body: res.body }).toMatchObject({ status: 200 });
  const [audio] = await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = 'audio'`, { id: c.videoId });
  return { response: res.body.data, audioJobId: audio?.id };
}

/** Uploads real bytes to the signed URLs the API handed the worker, like the Python worker does. */
async function uploadChunks(chunks: { index: number; uploadUrl: string }[]) {
  const sizes: { index: number; sizeBytes: number }[] = [];
  for (const chunk of chunks) {
    const bytes = Buffer.alloc(500 + chunk.index, chunk.index + 1);
    const sent = await put(chunk.uploadUrl, bytes, { 'Content-Type': 'audio/flac' });
    expect(sent.status).toBe(200);
    sizes.push({ index: chunk.index, sizeBytes: bytes.length });
  }
  return sizes;
}

async function finishAudio(audioJobId: string) {
  const started = await start(audioJobId);
  expect(started.action).toBe('run');
  const sizes = await uploadChunks(started.input.chunks);
  const res = await worker(`/${audioJobId}/complete`, {
    workerId: 'w1',
    attempt: started.attempt,
    result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes },
  });
  return { started, res };
}

describe('upload completion hands the video to the pipeline', () => {
  it('creates a queued job and a queue message in the same step', async () => {
    const c = await uploaded();
    const p = await status(c);
    expect(p).toMatchObject({ status: 'QUEUED', run: 1, progress: 0 });
    expect(p.stages.map((s) => [s.stage, s.status])).toEqual([
      ['metadata', 'QUEUED'],
      ['audio', 'WAITING'],
    ]);
    const messages = await outbox(c.jobId);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ topic: 'metadata', status: 'PENDING', payload: { jobId: c.jobId } });
    // The list API carries the same status for the library view.
    const list = await c.owner.get(wsPath(c.owner, `/videos?projectId=${c.projectId}`));
    expect(list.body.data.items[0]).toMatchObject({ processingStatus: 'QUEUED', processingProgress: 0, durationSeconds: null });
  });

  it('does not enqueue anything for an upload that was rejected', async () => {
    const owner = await TestClient.register(app);
    const project = await createProject(owner);
    const bad = Buffer.alloc(2_000, 1); // no mp4 signature
    const { initUpload, sendBytes } = await import('../../../../test/helpers');
    const init = await initUpload(owner, project.id, bad);
    await sendBytes(owner, init.body.data, bad);
    const done = await owner.post(wsPath(owner, `/uploads/${init.body.data.uploadId}/complete`));
    expect(done.status).toBe(422);
    const jobs = await sql(`SELECT 1 FROM processing_jobs WHERE source_video_id = :id`, { id: init.body.data.videoId });
    expect(jobs).toHaveLength(0);
  });
});

describe('worker API security', () => {
  it('rejects a missing or wrong token and exposes nothing', async () => {
    const c = await uploaded();
    expect((await worker(`/${c.jobId}/start`, { workerId: 'w' }, null)).status).toBe(401);
    expect((await worker(`/${c.jobId}/start`, { workerId: 'w' }, 'x'.repeat(40))).status).toBe(401);
    expect((await worker(`/${c.jobId}/start`, { workerId: 'w' }, TOKEN.slice(0, -1))).status).toBe(401);
    // A user's session cookie is not a worker credential.
    const asUser = await c.owner.post(`/../../internal/v1/jobs/${c.jobId}/start`, { workerId: 'w' });
    expect(asUser.status).not.toBe(200);
  });

  it('validates bodies and unknown jobs', async () => {
    expect((await worker('/not-a-uuid/start', { workerId: 'w' })).status).toBe(422);
    expect((await worker(`/${randomUUID()}/start`, { workerId: 'w' })).status).toBe(404);
    const c = await uploaded();
    expect((await worker(`/${c.jobId}/progress`, { workerId: 'w', attempt: 1, progress: 150 })).status).toBe(422);
  });

  it('does not mount the worker API at all when no token is configured', async () => {
    const noToken = buildTestApp({ INTERNAL_API_TOKEN: '' });
    const res = await request(noToken).post(`/internal/v1/jobs/${randomUUID()}/start`).send({ workerId: 'w' });
    expect(res.status).toBe(404);
  });
});

describe('the happy path: probe, extract audio, ready', () => {
  it('runs both stages, stores everything, and settles the usage', async () => {
    const c = await uploaded();

    const started = await start(c.jobId);
    expect(started).toMatchObject({ action: 'run', stage: 'metadata', attempt: 1, run: 1 });
    expect(started.input.inputUrl).toContain(`originals/${c.videoId}`);
    expect((await status(c)).status).toBe('PROCESSING');

    const hb = await worker(`/${c.jobId}/progress`, { workerId: 'w1', attempt: 1, progress: 40 });
    expect(hb.body.data).toEqual({ continue: true });

    const { audioJobId } = await finishMetadata(c, PROBE, started);
    expect(audioJobId).toBeDefined();
    const mid = await status(c);
    expect(mid.metadata).toMatchObject({ durationSeconds: 125.5, width: 1280, height: 720, hasAudio: true, videoCodec: 'h264' });
    expect(mid.stages[0]).toMatchObject({ status: 'COMPLETED', progress: 100 });
    expect(mid.progress).toBe(25); // metadata is 5 of the 20 weight units of a two-stage pipeline
    expect((await outbox(audioJobId!))[0]).toMatchObject({ topic: 'audio', status: 'PENDING' });

    // Quota is held as soon as the duration is known (126 s = ceil(125.5)).
    const [held] = await sql<{ reserved_quantity: string; status: string }>(
      `SELECT reserved_quantity, status FROM usage_reservations WHERE idempotency_key = :key`,
      { key: `ingest:${c.videoId}:1` },
    );
    expect(held).toMatchObject({ reserved_quantity: '126', status: 'ACTIVE' });

    const { started: audio, res } = await finishAudio(audioJobId!);
    expect(res.status).toBe(200);
    expect(audio.input).toMatchObject({ format: 'flac', sampleRate: 16_000, channels: 1 });
    expect(audio.input.chunks).toEqual([expect.objectContaining({ index: 0, startSeconds: 0, durationSeconds: 125.5 })]);

    const done = await status(c);
    expect(done).toMatchObject({ status: 'READY', progress: 100, error: null });
    expect(done.audio).toEqual([
      { index: 0, startSeconds: 0, durationSeconds: 125.5, ownedStartSeconds: 0, ownedEndSeconds: 125.5, sizeBytes: 500, format: 'flac', sampleRate: 16_000, channels: 1 },
    ]);
    expect(done.events.map((e) => e.type)).toEqual(['queued', 'started', 'completed', 'started', 'completed']);

    const [settled] = await sql<{ status: string; settled_quantity: string }>(
      `SELECT status, settled_quantity FROM usage_reservations WHERE idempotency_key = :key`,
      { key: `ingest:${c.videoId}:1` },
    );
    expect(settled).toMatchObject({ status: 'SETTLED', settled_quantity: '126' });

    const list = await c.owner.get(wsPath(c.owner, `/videos?projectId=${c.projectId}`));
    expect(list.body.data.items[0]).toMatchObject({ processingStatus: 'READY', processingProgress: 100, durationSeconds: 125.5 });
  });

  it('splits long audio into exact, gap-free chunks', async () => {
    const c = await uploaded();
    const long = { ...PROBE, durationSeconds: 3_000 }; // default chunk length is 1200 s
    const { audioJobId } = await finishMetadata(c, long);
    const started = await start(audioJobId!);
    const chunks = started.input.chunks as { index: number; startSeconds: number; durationSeconds: number; uploadUrl: string }[];
    expect(chunks.map((x) => [x.startSeconds, x.durationSeconds])).toEqual([
      [0, 1200],
      [1200, 1200],
      [2400, 600],
    ]);
    const sizes = await uploadChunks(chunks);
    const res = await worker(`/${audioJobId}/complete`, {
      workerId: 'w1',
      attempt: started.attempt,
      result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes },
    });
    expect(res.status).toBe(200);
    expect((await status(c)).audio).toHaveLength(3);
  });
});

describe('duplicates, stale workers and fencing', () => {
  it('lets only one worker claim a job and skips duplicate deliveries', async () => {
    const c = await uploaded();
    const first = await start(c.jobId, 'w1');
    expect(first.action).toBe('run');
    const dup = await start(c.jobId, 'w2'); // same message delivered to a second worker
    expect(dup).toEqual({ action: 'skip', reason: 'in_progress' });

    await finishMetadata(c, PROBE, first);
  });

  it('skips a job that is already finished', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    expect(await start(c.jobId)).toEqual({ action: 'skip', reason: 'completed' });
    await finishAudio(audioJobId!);
    expect(await start(audioJobId!)).toEqual({ action: 'skip', reason: 'completed' });
  });

  it('rejects results from a worker that does not hold the attempt', async () => {
    const c = await uploaded();
    const s = await start(c.jobId, 'w1');
    const wrongWorker = await worker(`/${c.jobId}/complete`, { workerId: 'w2', attempt: s.attempt, result: PROBE });
    expect(wrongWorker.status).toBe(409);
    expect(wrongWorker.body.error.code).toBe('JOB_NOT_ACTIVE');
    const wrongAttempt = await worker(`/${c.jobId}/complete`, { workerId: 'w1', attempt: 2, result: PROBE });
    expect(wrongAttempt.status).toBe(409);
    const stale = await worker(`/${c.jobId}/progress`, { workerId: 'w2', attempt: 1, progress: 10 });
    expect(stale.body.data).toMatchObject({ continue: false });
    expect((await status(c)).metadata).toBeNull();
  });

  it('is idempotent when a completion is delivered twice', async () => {
    const c = await uploaded();
    const s = await start(c.jobId);
    expect((await worker(`/${c.jobId}/complete`, { workerId: 'w1', attempt: s.attempt, result: PROBE })).status).toBe(200);
    // The second delivery finds the job no longer active: refused, nothing duplicated.
    expect((await worker(`/${c.jobId}/complete`, { workerId: 'w1', attempt: s.attempt, result: PROBE })).status).toBe(409);
    expect(await sql(`SELECT 1 FROM processing_jobs WHERE source_video_id = :id AND stage = 'audio'`, { id: c.videoId })).toHaveLength(1);
    expect(await sql(`SELECT 1 FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` })).toHaveLength(1);
  });
});

describe('failures, retries and the retry budget', () => {
  it('retries a transient failure with backoff and then succeeds', async () => {
    const c = await uploaded();
    const s1 = await start(c.jobId);
    const failed = await worker(`/${c.jobId}/fail`, { workerId: 'w1', attempt: s1.attempt, code: 'IO_ERROR', message: 'Connection reset', retryable: true });
    expect(failed.body.data).toMatchObject({ retry: true, delayMs: 15_000 });

    const p = await status(c);
    expect(p.status).toBe('PROCESSING'); // still in flight, not failed
    expect(p.stages[0]).toMatchObject({ status: 'RETRYING', attempt: 1, error: { code: 'IO_ERROR' } });
    const messages = await outbox(c.jobId);
    expect(messages).toHaveLength(2);
    expect(messages[1]!.available_at.getTime()).toBeGreaterThan(Date.now() + 10_000); // delayed, durable

    const s2 = await start(c.jobId);
    expect(s2).toMatchObject({ action: 'run', attempt: 2 });
    expect((await worker(`/${c.jobId}/complete`, { workerId: 'w1', attempt: 2, result: PROBE })).status).toBe(200);
    expect((await status(c)).stages[0]).toMatchObject({ status: 'COMPLETED', attempt: 2, error: null });
  });

  it('fails the video once the attempts run out, with an actionable error, and holds no quota', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const s = await start(audioJobId!);
      expect(s.attempt).toBe(attempt);
      const res = await worker(`/${audioJobId}/fail`, { workerId: 'w1', attempt, code: 'FFMPEG_FAILED', message: 'ffmpeg exited with 1', retryable: true });
      expect(res.body.data.retry).toBe(attempt < 3);
    }
    const p = await status(c);
    expect(p.status).toBe('FAILED');
    expect(p.error).toMatchObject({ code: 'FFMPEG_FAILED', stage: 'audio', retryable: true });
    const [r] = await sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` });
    expect(r!.status).toBe('RELEASED');
  });

  it('fails immediately on a permanent error such as a corrupt file', async () => {
    const c = await uploaded();
    const s = await start(c.jobId);
    const res = await worker(`/${c.jobId}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'CORRUPT_MEDIA', message: 'The file is damaged or not a valid video.', retryable: false });
    expect(res.body.data).toEqual({ retry: false });
    const p = await status(c);
    expect(p).toMatchObject({ status: 'FAILED', error: { code: 'CORRUPT_MEDIA', stage: 'metadata', retryable: false } });
    expect(await outbox(c.jobId)).toHaveLength(1); // nothing re-queued
  });

  it.each([
    ['no audio track', { ...PROBE, hasAudio: false, audioCodec: null }, 'NO_AUDIO'],
    ['no video stream', { ...PROBE, width: null, height: null }, 'NO_VIDEO'],
    ['zero duration', { ...PROBE, durationSeconds: 0 }, 'DURATION_INVALID'],
    ['longer than allowed', { ...PROBE, durationSeconds: getEnv().MAX_VIDEO_DURATION_SECONDS + 1 }, 'VIDEO_TOO_LONG'],
  ])('rejects a probe with %s', async (_label, probe, code) => {
    const c = await uploaded();
    const { response, audioJobId } = await finishMetadata(c, probe);
    expect(response.status).toBe('failed');
    expect(audioJobId).toBeUndefined();
    expect((await status(c)).error).toMatchObject({ code, stage: 'metadata', retryable: false });
  });

  it('refuses a malformed probe result instead of storing it', async () => {
    const c = await uploaded();
    const { response } = await finishMetadata(c, { durationSeconds: 'soon' });
    expect(response.status).toBe('failed');
    const p = await status(c);
    expect(p.error!.code).toBe('BAD_WORKER_RESULT');
    expect(p.metadata).toBeNull();
  });

  it('retries when an audio chunk the worker reported is not actually in storage', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    const s = await start(audioJobId!);
    // The worker claims success but never uploaded anything.
    const res = await worker(`/${audioJobId}/complete`, {
      workerId: 'w1',
      attempt: s.attempt,
      result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: [{ index: 0, sizeBytes: 999 }] },
    });
    expect(res.body.data.status).toBe('failed');
    const p = await status(c);
    expect(p.status).toBe('PROCESSING');
    expect(p.stages[1]).toMatchObject({ status: 'RETRYING', error: { code: 'ARTIFACT_MISSING' } });
    expect(p.audio).toHaveLength(0);
  });

  it('refuses a chunk whose stored size differs from the reported size', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    const s = await start(audioJobId!);
    const sizes = await uploadChunks(s.input.chunks);
    const res = await worker(`/${audioJobId}/complete`, {
      workerId: 'w1',
      attempt: s.attempt,
      result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: [{ index: 0, sizeBytes: sizes[0]!.sizeBytes + 1 }] },
    });
    expect(res.body.data.status).toBe('failed');
    expect((await status(c)).audio).toHaveLength(0);
  });
});

describe('plan limits', () => {
  it('stops after probing when the video exceeds the remaining processing time, and can be retried', async () => {
    const c = await uploaded('basic'); // Basic = 30 minutes
    const { response, audioJobId } = await finishMetadata(c, { ...PROBE, durationSeconds: 3_600 });
    expect(response.status).toBe('failed');
    expect(audioJobId).toBeUndefined();
    const p = await status(c);
    expect(p.status).toBe('FAILED');
    expect(p.error).toMatchObject({ code: 'QUOTA_EXCEEDED', stage: 'metadata', retryable: true });
    expect(p.error!.message).toMatch(/upgrade/i);
    expect(p.metadata!.durationSeconds).toBe(3_600); // the probe itself was fine and is kept

    // After upgrading, Retry starts a fresh run that fits.
    await sql(`UPDATE subscriptions SET plan_id = (SELECT id FROM plans WHERE code = 'pro') WHERE workspace_id = :id`, { id: c.owner.workspaceId });
    const retried = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(retried.status).toBe(200);
    expect(retried.body.data).toMatchObject({ status: 'QUEUED', run: 2, error: null });
  });

  it('blocks a retry while there is no active plan', async () => {
    const c = await uploaded();
    const s = await start(c.jobId);
    await worker(`/${c.jobId}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'CORRUPT_MEDIA', message: 'bad', retryable: false });
    await sql(`UPDATE subscriptions SET status = 'CANCELLED' WHERE workspace_id = :id`, { id: c.owner.workspaceId });
    const res = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('SUBSCRIPTION_REQUIRED');
  });

  it('counts processing time only once per run, even if the quota check is repeated', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    await finishAudio(audioJobId!);
    const [row] = await sql<{ used: string }>(`SELECT COALESCE(SUM(quantity),0) AS used FROM usage_ledger WHERE workspace_id = :id`, { id: c.owner.workspaceId });
    expect(row!.used).toBe('126');
  });
});

describe('cancel and retry by the user', () => {
  it('cancels a queued video and tells a running worker to stop', async () => {
    const c = await uploaded();
    const s = await start(c.jobId);
    const res = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/cancel`));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'CANCELLED' });

    const hb = await worker(`/${c.jobId}/progress`, { workerId: 'w1', attempt: s.attempt, progress: 50 });
    expect(hb.body.data).toEqual({ continue: false, reason: 'cancelled' });
    expect((await worker(`/${c.jobId}/complete`, { workerId: 'w1', attempt: s.attempt, result: PROBE })).status).toBe(409);
    expect(await start(c.jobId)).toEqual({ action: 'skip', reason: 'cancelled' });
  });

  it('releases held quota when cancelled mid-audio', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    await start(audioJobId!);
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/cancel`))).status).toBe(200);
    const [r] = await sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` });
    expect(r!.status).toBe('RELEASED');
  });

  it('cannot cancel what is not running, or retry what is running or done', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`))).status).toBe(409); // in flight
    await finishAudio(audioJobId!);
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/cancel`))).status).toBe(409); // already done
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`))).status).toBe(409); // already ready
  });

  it('retries a failed video as a fresh run with its own job and message', async () => {
    const c = await uploaded();
    const s = await start(c.jobId);
    await worker(`/${c.jobId}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'CORRUPT_MEDIA', message: 'bad', retryable: false });
    const res = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'QUEUED', run: 2, error: null });
    expect(res.body.data.stages[0]).toMatchObject({ status: 'QUEUED', attempt: 0 });
    const jobs = await sql<{ run: number; id: string }>(`SELECT id, run FROM processing_jobs WHERE source_video_id = :id AND stage = 'metadata' ORDER BY run`, { id: c.videoId });
    expect(jobs.map((j) => j.run)).toEqual([1, 2]);
    expect(await outbox(jobs[1]!.id)).toHaveLength(1);
    // The old run's job cannot be revived.
    expect(await start(c.jobId)).toEqual({ action: 'skip', reason: 'failed' });
  });

  it('works for a video that was uploaded before the pipeline existed', async () => {
    const c = await uploaded();
    await sql(`DELETE FROM processing_jobs WHERE source_video_id = :id`, { id: c.videoId });
    await sql(`UPDATE source_videos SET processing_status = 'NOT_STARTED', processing_run = 0 WHERE id = :id`, { id: c.videoId });
    const res = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'QUEUED', run: 1 });
  });
});

describe('partial audio never outlives its run', () => {
  const prefix = (c: Ctx, run?: number) =>
    `workspaces/${c.owner.workspaceId}/projects/${c.projectId}/audio/${c.videoId}/${run ? `run-${run}/` : ''}`;

  /** Gets the audio job running and uploads one chunk, like a worker that is part-way through. */
  async function midAudio(c: Ctx) {
    const { audioJobId } = await finishMetadata(c, { ...PROBE, durationSeconds: 3_000 });
    const s = await start(audioJobId!);
    await uploadChunks([s.input.chunks[0]]);
    expect(await storage.listObjects(prefix(c, 1))).toHaveLength(1);
    return { audioJobId: audioJobId!, started: s };
  }

  it('removes uploaded chunks when the user cancels', async () => {
    const c = await uploaded();
    await midAudio(c);
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/cancel`))).status).toBe(200);
    expect(await storage.listObjects(prefix(c))).toHaveLength(0);
  });

  it('removes uploaded chunks when the stage fails for good', async () => {
    const c = await uploaded();
    const { audioJobId, started } = await midAudio(c);
    await worker(`/${audioJobId}/fail`, { workerId: 'w1', attempt: started.attempt, code: 'CORRUPT_MEDIA', message: 'bad', retryable: false });
    expect((await status(c)).status).toBe('FAILED');
    expect(await storage.listObjects(prefix(c))).toHaveLength(0);
  });

  it('keeps chunks while a retry of the same stage is still pending', async () => {
    const c = await uploaded();
    const { audioJobId, started } = await midAudio(c);
    await worker(`/${audioJobId}/fail`, { workerId: 'w1', attempt: started.attempt, code: 'IO_ERROR', message: 'blip', retryable: true });
    expect((await status(c)).stages[1]).toMatchObject({ status: 'RETRYING' });
    // The retry rewrites the same keys, so nothing needs to be (or is) deleted yet.
    expect(await storage.listObjects(prefix(c, 1))).toHaveLength(1);
  });

  it('clears leftovers of earlier runs when the video is retried', async () => {
    const c = await uploaded();
    await midAudio(c);
    await sql(`UPDATE processing_jobs SET status = 'FAILED' WHERE source_video_id = :id`, { id: c.videoId });
    await sql(`UPDATE source_videos SET processing_status = 'FAILED' WHERE id = :id`, { id: c.videoId });
    expect(await storage.listObjects(prefix(c))).toHaveLength(1);
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`))).status).toBe(200);
    expect(await storage.listObjects(prefix(c))).toHaveLength(0);
  });

  it('keeps the audio of a finished run when a different run is cancelled elsewhere', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    await finishAudio(audioJobId!);
    expect(await storage.listObjects(prefix(c, 1))).toHaveLength(1);
    // Cancelling a READY video is refused, and must not touch its audio.
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/cancel`))).status).toBe(409);
    expect(await storage.listObjects(prefix(c, 1))).toHaveLength(1);
  });
});

describe('access control', () => {
  async function team(roles: WorkspaceRole[]) {
    const c = await uploaded();
    const members: TestClient[] = [];
    for (const role of roles) {
      const m = await TestClient.register(app, { name: role });
      await models().WorkspaceMember.create({ workspaceId: c.owner.workspaceId, userId: m.user.id, role });
      m.session = { ...m.session!, workspaces: [{ ...m.session!.workspaces[0]!, id: c.owner.workspaceId }] };
      members.push(m);
    }
    return { c, members };
  }

  it('lets viewers see status but not cancel or retry', async () => {
    const { c, members } = await team(['VIEWER', 'EDITOR']);
    const [viewer, editor] = members as [TestClient, TestClient];
    const base = `/videos/${c.videoId}/processing`;
    expect((await viewer.get(wsPath(viewer, base))).status).toBe(200);
    expect((await viewer.post(wsPath(viewer, `${base}/cancel`))).status).toBe(403);
    expect((await viewer.post(wsPath(viewer, `${base}/retry`))).status).toBe(403);
    expect((await editor.post(wsPath(editor, `${base}/cancel`))).status).toBe(200);
  });

  it('hides other workspaces completely', async () => {
    const c = await uploaded();
    const stranger = await TestClient.register(app);
    const path = (rest: string) => `/workspaces/${stranger.workspaceId}/videos/${c.videoId}/processing${rest}`;
    expect((await stranger.get(path(''))).status).toBe(404);
    expect((await stranger.post(path('/cancel'))).status).toBe(404);
    expect((await stranger.post(path('/retry'))).status).toBe(404);
    // And a guessed workspace id the stranger is not a member of looks the same.
    const foreign = await stranger.get(`/workspaces/${c.owner.workspaceId}/videos/${c.videoId}/processing`);
    expect(foreign.status).toBe(404);
  });
});

describe('reconciliation', () => {
  const reconcile = async () => {
    const sequelize = getSequelize();
    const { buildServices } = await import('../../../container');
    const services = buildServices(getEnv(), sequelize, models());
    return services.processing.reconcileOnce();
  };

  it('retries a job whose worker stopped heartbeating', async () => {
    const c = await uploaded();
    await start(c.jobId);
    await sql(`UPDATE processing_jobs SET heartbeat_at = now() - interval '1 hour' WHERE id = :id`, { id: c.jobId });
    const result = await reconcile();
    expect(result.stalled).toBeGreaterThanOrEqual(1);
    const p = await status(c);
    expect(p.stages[0]).toMatchObject({ status: 'RETRYING', error: { code: 'WORKER_STALLED' } });
    expect(await outbox(c.jobId)).toHaveLength(2);
    // The crashed worker's late result is refused; the new attempt proceeds.
    expect((await worker(`/${c.jobId}/complete`, { workerId: 'w1', attempt: 1, result: PROBE })).status).toBe(409);
    expect(await start(c.jobId, 'w2')).toMatchObject({ action: 'run', attempt: 2 });
  });

  it('fails a job that keeps stalling once attempts are exhausted', async () => {
    const c = await uploaded();
    await sql(`UPDATE processing_jobs SET max_attempts = 1 WHERE id = :id`, { id: c.jobId });
    await start(c.jobId);
    await sql(`UPDATE processing_jobs SET heartbeat_at = now() - interval '1 hour' WHERE id = :id`, { id: c.jobId });
    await reconcile();
    expect((await status(c)).error).toMatchObject({ code: 'WORKER_STALLED', stage: 'metadata' });
  });

  it('re-publishes a job that has been waiting for a worker too long', async () => {
    const c = await uploaded();
    // Other tests leave waiting jobs behind in the shared test database; make sure only this one is overdue.
    await sql(`UPDATE processing_jobs SET updated_at = now() WHERE status IN ('QUEUED','RETRYING') AND id <> :id`, { id: c.jobId });
    await sql(`UPDATE processing_jobs SET updated_at = now() - interval '2 hours' WHERE id = :id`, { id: c.jobId });
    const result = await reconcile();
    expect(result.republished).toBeGreaterThanOrEqual(1);
    expect(await outbox(c.jobId)).toHaveLength(2);
    // A duplicate message is harmless: only the first start wins.
    expect((await start(c.jobId, 'w1')).action).toBe('run');
    expect((await start(c.jobId, 'w2')).action).toBe('skip');
  });
});

describe('deleting a video', () => {
  it('removes the extracted audio from storage and frees held quota', async () => {
    const c = await uploaded();
    const { audioJobId } = await finishMetadata(c);
    const s = await start(audioJobId!);
    const sizes = await uploadChunks(s.input.chunks);
    await worker(`/${audioJobId}/complete`, {
      workerId: 'w1',
      attempt: s.attempt,
      result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes },
    });
    const keys = (await status(c)).audio.length;
    expect(keys).toBe(1);
    const prefix = `workspaces/${c.owner.workspaceId}/projects/${c.projectId}/audio/${c.videoId}/`;
    expect(await storage.listObjects(prefix)).toHaveLength(1);

    expect((await c.owner.delete(wsPath(c.owner, `/videos/${c.videoId}`))).status).toBe(204);
    expect(await storage.listObjects(prefix)).toHaveLength(0);
    expect(await sql(`SELECT 1 FROM processing_jobs WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });

  it('releases a reservation held by a video deleted mid-processing', async () => {
    const c = await uploaded();
    await finishMetadata(c);
    expect((await c.owner.delete(wsPath(c.owner, `/videos/${c.videoId}`))).status).toBe(204);
    const [r] = await sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` });
    expect(r!.status).toBe('RELEASED');
  });
});
