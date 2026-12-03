import { QueryTypes } from 'sequelize';
import request from 'supertest';
import type { ScenesDto, VideoProcessingDto, WorkspaceRole } from '@clipo/shared-types';
import { getEnv } from '../../../config/env';
import { getSequelize } from '../../../database/sequelize';
import { S3StorageProvider } from '../../../integrations/storage/s3.storage';
import { buildTestApp, closeDb, createProject, fakeVideo, models, put, TestClient, uploadVideo, wsPath } from '../../../../test/helpers';

/** Whole pipeline on: transcription, scenes and visual analysis. Small budgets so selection is visible. */
const app = buildTestApp({
  TRANSCRIPTION_ENABLED: true,
  SCENES_ENABLED: true,
  VISUAL_ANALYSIS_ENABLED: true,
  SCENES_MAX_FRAMES: 10,
  VISUAL_MAX_FRAMES: 2,
});
/** Scenes only: READY right after the scene stage. */
const scenesOnly = buildTestApp({ SCENES_ENABLED: true, SCENES_MAX_FRAMES: 10 });
const storage = new S3StorageProvider(getEnv());
const TOKEN = process.env.INTERNAL_API_TOKEN!;
afterAll(closeDb);

const sql = <T extends object>(query: string, replacements: Record<string, unknown> = {}) =>
  getSequelize().query<T>(query, { replacements, type: QueryTypes.SELECT });
const post = (server: typeof app, path: string, body: object, token: string | null = TOKEN) => {
  const req = request(server).post(`/internal/v1/jobs${path}`);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};
const worker = (path: string, body: object, token: string | null = TOKEN) => post(app, path, body, token);

const DURATION = 100;
const PROBE = {
  durationSeconds: DURATION,
  container: 'mov,mp4',
  width: 1280,
  height: 720,
  frameRate: 30,
  bitrate: 1_000_000,
  rotation: 0,
  videoCodec: 'h264',
  audioCodec: 'aac',
  audioChannels: 2,
  audioSampleRate: 48_000,
  hasAudio: true,
  sizeBytes: 2_000,
  streams: [],
};
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(700, 9)]);

interface Ctx {
  owner: TestClient;
  projectId: string;
  videoId: string;
  metadataJobId: string;
}

async function uploaded(server: typeof app = app): Promise<Ctx> {
  const owner = await TestClient.register(server);
  const project = await createProject(owner);
  const { video } = await uploadVideo(owner, project.id, fakeVideo(2_000));
  const [job] = await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = 'metadata'`, { id: video.id });
  return { owner, projectId: project.id, videoId: video.id, metadataJobId: job!.id };
}

const jobId = async (c: Ctx, stage: string) =>
  (await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = :stage ORDER BY run DESC LIMIT 1`, { id: c.videoId, stage }))[0]?.id;

async function start(id: string, workerId = 'w1', server: typeof app = app) {
  const res = await post(server, `/${id}/start`, { workerId });
  expect(res.status).toBe(200);
  return res.body.data;
}

/** metadata -> audio -> (transcription) done, exactly like the real workers; returns the id of the next job. */
async function through(c: Ctx, stage: 'audio' | 'transcription', server: typeof app = app): Promise<string> {
  const m = await start(c.metadataJobId, 'w1', server);
  expect((await post(server, `/${c.metadataJobId}/complete`, { workerId: 'w1', attempt: m.attempt, result: PROBE })).status).toBe(200);
  const audioId = (await jobId(c, 'audio'))!;
  const a = await start(audioId, 'w1', server);
  const sizes: { index: number; sizeBytes: number }[] = [];
  for (const chunk of a.input.chunks) {
    const bytes = Buffer.alloc(800, 3);
    expect((await put(chunk.uploadUrl, bytes, { 'Content-Type': 'audio/flac' })).status).toBe(200);
    sizes.push({ index: chunk.index, sizeBytes: bytes.length });
  }
  expect((await post(server, `/${audioId}/complete`, { workerId: 'w1', attempt: a.attempt, result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes } })).status).toBe(200);
  if (stage === 'audio') return (await jobId(c, 'scenes'))!;

  const tId = (await jobId(c, 'transcription'))!;
  const t = await start(tId, 'w1', server);
  for (const chunk of t.input.chunks) {
    const body = { workerId: 'w1', attempt: t.attempt, provider: 'elevenlabs', model: 'scribe_v2', languageCode: 'eng', languageProbability: 0.9, audioDurationSeconds: chunk.durationSeconds, words: [] };
    expect((await post(server, `/${tId}/chunks/${chunk.index}`, body)).status).toBe(200);
  }
  expect((await post(server, `/${tId}/complete`, { workerId: 'w1', attempt: t.attempt, result: {} })).status).toBe(200);
  return (await jobId(c, 'scenes'))!;
}

const frame = (index: number, sceneIndex: number, timestamp: number, extra: object = {}) => ({
  index,
  sceneIndex,
  kind: 'SCENE_KEY',
  timestamp,
  width: 1280,
  height: 720,
  sizeBytes: JPEG.length,
  sharpness: 120 + index,
  brightness: 110,
  faces: [],
  ...extra,
});

const SCENES = [
  { start: 0, end: 20 },
  { start: 20, end: 45 },
  { start: 45, end: 70 },
  { start: 70, end: DURATION },
];
const FRAMES = [frame(0, 0, 10), frame(1, 1, 32.5, { faces: [{ x: 0.4, y: 0.2, w: 0.2, h: 0.3 }] }), frame(2, 2, 57.5), frame(3, 3, 85)];

/** Starts the scene job, asks for upload URLs, uploads the JPEGs, and returns what `complete` needs. */
async function sceneRun(id: string, frames = FRAMES, server: typeof app = app) {
  const s = await start(id, 'w1', server);
  const urls = await post(server, `/${id}/frame-urls`, { workerId: 'w1', attempt: s.attempt, count: frames.length });
  expect(urls.status).toBe(200);
  for (const u of urls.body.data.urls) expect((await put(u.uploadUrl, JPEG, { 'Content-Type': 'image/jpeg' })).status).toBe(200);
  return { started: s, complete: (result: object = { scenes: SCENES, frames }) => post(server, `/${id}/complete`, { workerId: 'w1', attempt: s.attempt, result }) };
}

const analysis = (extra: object = {}) => ({
  contentType: 'talking_head',
  peopleCount: 1,
  speakerPosition: 'center',
  subject: 'A person speaking',
  hasOnScreenText: false,
  verticalCrop: 'good',
  verticalCropReason: 'Centred face',
  ...extra,
});
const analyse = (id: string, attempt: number, frameId: string, body: object = {}) =>
  worker(`/${id}/frames/${frameId}/analysis`, { workerId: 'w1', attempt, provider: 'openai-compatible', model: 'vision-1', analysis: analysis(), ...body });

const status = async (c: Ctx): Promise<VideoProcessingDto> => (await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/processing`))).body.data;
const scenesOf = (c: Ctx, query = '') => c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/scenes${query}`));
const reservation = (c: Ctx) => sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE workspace_id = :w ORDER BY created_at DESC LIMIT 1`, { w: c.owner.workspaceId });
const framePrefix = (c: Ctx, run?: number) => `workspaces/${c.owner.workspaceId}/projects/${c.projectId}/frames/${c.videoId}/${run ? `run-${run}/` : ''}`;

/** Drives a full-pipeline video all the way to the visual stage, returning the visual job id. */
async function toVisual(c: Ctx): Promise<string> {
  const sceneId = await through(c, 'transcription');
  const { complete } = await sceneRun(sceneId);
  expect((await complete()).body.data.status).toBe('completed');
  return (await jobId(c, 'visual-analysis'))!;
}

describe('the scene stage is part of the pipeline when enabled', () => {
  it('queues a scene job after transcription, with the stage list and weights from configuration', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const p = await status(c);
    expect(p.stages.map((s) => [s.stage, s.status])).toEqual([
      ['metadata', 'COMPLETED'],
      ['audio', 'COMPLETED'],
      ['transcription', 'COMPLETED'],
      ['scenes', 'QUEUED'],
      ['visual-analysis', 'WAITING'],
    ]);
    expect(p.status).toBe('PROCESSING');
    expect(p.progress).toBeGreaterThan(50);
    expect(p.progress).toBeLessThan(75);
    const [msg] = await sql<{ topic: string }>(`SELECT topic FROM outbox_events WHERE aggregate_id = :id`, { id });
    expect(msg!.topic).toBe('scenes');
    expect((await reservation(c))[0]!.status).toBe('ACTIVE'); // quota is held until the LAST stage
  });

  it('tells the worker the detection parameters and hands it a signed URL for the original', async () => {
    const c = await uploaded();
    const s = await start(await through(c, 'transcription'));
    expect(s).toMatchObject({ action: 'run', stage: 'scenes' });
    expect(s.input).toMatchObject({ durationSeconds: DURATION, threshold: 27, minSceneSeconds: 1.5, maxFrames: 10, sampleEverySeconds: 15, frameMaxWidth: 1280 });
    expect(s.input.inputUrl).toContain(`originals/${c.videoId}`);
  });

  it('runs scenes straight after audio when transcription is off', async () => {
    const c = await uploaded(scenesOnly);
    const id = await through(c, 'audio', scenesOnly);
    expect((await start(id, 'w1', scenesOnly)).stage).toBe('scenes');
    const p = (await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/processing`))).body.data as VideoProcessingDto;
    expect(p.stages.map((s) => s.stage)).toEqual(['metadata', 'audio', 'scenes']);
  });
});

describe('frame upload URLs', () => {
  it('issues one working upload URL per frame, for the run', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const s = await start(id);
    const res = await worker(`/${id}/frame-urls`, { workerId: 'w1', attempt: s.attempt, count: 3 });
    expect(res.body.data.urls.map((u: { index: number }) => u.index)).toEqual([0, 1, 2]);
    expect((await put(res.body.data.urls[1].uploadUrl, JPEG, { 'Content-Type': 'image/jpeg' })).status).toBe(200);
    expect(await storage.listObjects(framePrefix(c, 1))).toEqual([expect.stringMatching(/run-1\/frame-0001\.jpg$/)]);
  });

  it('refuses more than the cap, a wrong stage, a stranger and a bad token', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const s = await start(id);
    expect((await worker(`/${id}/frame-urls`, { workerId: 'w1', attempt: s.attempt, count: 11 })).status).toBe(422);
    expect((await worker(`/${id}/frame-urls`, { workerId: 'w1', attempt: s.attempt, count: 0 })).status).toBe(422);
    expect((await worker(`/${id}/frame-urls`, { workerId: 'intruder', attempt: s.attempt, count: 2 })).status).toBe(409);
    expect((await worker(`/${id}/frame-urls`, { workerId: 'w1', attempt: s.attempt, count: 2 }, null)).status).toBe(401);
    expect((await worker(`/${c.metadataJobId}/frame-urls`, { workerId: 'w1', attempt: 1, count: 2 })).status).toBe(409); // not the scene job
  });
});

describe('completing the scene stage', () => {
  it('stores scenes and frames, selects a few for analysis, and moves on', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const { complete } = await sceneRun(id);
    const res = await complete();
    expect(res.body.data.status).toBe('completed');

    const p = await status(c);
    expect(p.status).toBe('PROCESSING'); // the visual stage is next
    expect(p.stages.find((s) => s.stage === 'visual-analysis')!.status).toBe('QUEUED');
    expect(p.scenes).toMatchObject({ sceneCount: 4, frameCount: 4, framesWithFaces: 1, selectedCount: 2, analyzedCount: 0 });
    expect(p.events.map((e) => e.message)).toContain('Found 4 scenes and kept 4 frames');
    const [msg] = await sql<{ topic: string }>(`SELECT topic FROM outbox_events WHERE aggregate_id = :id`, { id: (await jobId(c, 'visual-analysis'))! });
    expect(msg!.topic).toBe('visual-analysis');
  });

  it('serves the scenes with working signed thumbnails and pages them', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    await (await sceneRun(id)).complete();
    const res = await scenesOf(c);
    expect(res.status).toBe(200);
    const body = res.body.data as ScenesDto;
    expect(body.scenes.map((s) => [s.index, s.start, s.end])).toEqual([[0, 0, 20], [1, 20, 45], [2, 45, 70], [3, 70, 100]]);
    expect(body.scenes[1]!.frames[0]).toMatchObject({ kind: 'SCENE_KEY', timestamp: 32.5, faces: [{ x: 0.4, y: 0.2, w: 0.2, h: 0.3 }], analysis: null });
    const img = await fetch(body.scenes[0]!.frames[0]!.url);
    expect(img.status).toBe(200);
    expect(Buffer.from(await img.arrayBuffer()).equals(JPEG)).toBe(true);

    const first = (await scenesOf(c, '?limit=2')).body.data as ScenesDto;
    expect(first.scenes).toHaveLength(2);
    expect(first.nextOffset).toBe(2);
    const last = (await scenesOf(c, '?offset=2&limit=500')).body.data as ScenesDto;
    expect(last.scenes.map((s) => s.index)).toEqual([2, 3]);
    expect(last.nextOffset).toBeNull();
    expect((await scenesOf(c, '?limit=9999')).status).toBe(422);
  });

  it('ends the video READY after the scene stage when visual analysis is off, and selects nothing', async () => {
    const c = await uploaded(scenesOnly);
    const id = await through(c, 'audio', scenesOnly);
    const { complete } = await sceneRun(id, FRAMES, scenesOnly);
    expect((await complete()).body.data.status).toBe('completed');
    const p = (await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/processing`))).body.data as VideoProcessingDto;
    expect(p.status).toBe('READY');
    expect(p.scenes).toMatchObject({ sceneCount: 4, selectedCount: 0 });
    expect((await reservation(c))[0]!.status).toBe('SETTLED');
  });

  it('rejects scenes that do not cover the video, permanently, with nothing stored', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const { complete } = await sceneRun(id);
    const res = await complete({ scenes: [{ start: 0, end: 30 }], frames: [frame(0, 0, 10)] });
    expect(res.body.data.status).toBe('failed');
    const p = await status(c);
    expect(p).toMatchObject({ status: 'FAILED', error: { code: 'BAD_WORKER_RESULT', stage: 'scenes' } });
    expect(p.scenes).toBeNull();
    expect(await sql(`SELECT 1 FROM scenes WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
    expect(await storage.listObjects(framePrefix(c))).toHaveLength(0); // its uploaded frames were cleaned
  });

  it('retries when a reported frame is not really in storage', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const s = await start(id);
    const urls = await worker(`/${id}/frame-urls`, { workerId: 'w1', attempt: s.attempt, count: 4 });
    for (const u of urls.body.data.urls.slice(0, 3)) await put(u.uploadUrl, JPEG, { 'Content-Type': 'image/jpeg' }); // frame 3 never uploaded
    const res = await worker(`/${id}/complete`, { workerId: 'w1', attempt: s.attempt, result: { scenes: SCENES, frames: FRAMES } });
    expect(res.body.data.status).toBe('failed');
    expect((await status(c)).stages.find((x) => x.stage === 'scenes')).toMatchObject({ status: 'RETRYING', error: { code: 'ARTIFACT_MISSING' } });
    expect(await sql(`SELECT 1 FROM scenes WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });

  it('retries when a stored frame has a different size than reported', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const { complete } = await sceneRun(id);
    const lying = FRAMES.map((f) => ({ ...f, sizeBytes: f.sizeBytes + 1 }));
    expect((await complete({ scenes: SCENES, frames: lying })).body.data.status).toBe('failed');
    expect((await status(c)).stages.find((x) => x.stage === 'scenes')!.status).toBe('RETRYING');
  });

  it('rejects more frames than the cap and unreadable results', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const { complete } = await sceneRun(id);
    const many = Array.from({ length: 11 }, (_, i) => frame(i, 0, 5));
    expect((await complete({ scenes: [{ start: 0, end: DURATION }], frames: many })).body.data.status).toBe('failed');
    expect((await status(c)).error!.code).toBe('BAD_WORKER_RESULT');
  });

  it('replaces the scenes of an earlier run instead of piling up', async () => {
    const c = await uploaded(scenesOnly);
    const id = await through(c, 'audio', scenesOnly);
    await (await sceneRun(id, FRAMES, scenesOnly)).complete();
    expect(await sql(`SELECT 1 FROM scenes WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(4);
    // A later run (here simulated by persisting again through the service) must replace, never duplicate.
    const { buildServices } = await import('../../../container');
    const services = buildServices({ ...getEnv(), SCENES_ENABLED: true, SCENES_MAX_FRAMES: 10 }, getSequelize(), models());
    const ref = { workspaceId: c.owner.workspaceId, videoId: c.videoId, projectId: c.projectId, run: 1 };
    const small = { scenes: [{ start: 0, end: DURATION }], frames: [{ ...FRAMES[0]!, sceneIndex: 0, kind: 'SCENE_KEY' as const }] };
    await getSequelize().transaction((tx) => (services as unknown as { processing: { deps: { scenes: { persist: (...a: unknown[]) => Promise<unknown> } } } }).processing.deps.scenes.persist(tx, ref, small, false, DURATION));
    expect(await sql(`SELECT 1 FROM scenes WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(1);
    expect(await sql(`SELECT 1 FROM video_frames WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(1);
  });
});

describe('visual analysis', () => {
  it('hands the worker only the selected frames, with download URLs that serve the picture', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    expect(s).toMatchObject({ action: 'run', stage: 'visual-analysis' });
    expect(s.input.frames).toHaveLength(2); // VISUAL_MAX_FRAMES, out of 4 stored
    for (const f of s.input.frames) {
      expect(f.done).toBe(false);
      const img = await fetch(f.downloadUrl);
      expect(img.status).toBe(200);
      expect((await img.arrayBuffer()).byteLength).toBe(JPEG.length);
    }
    expect(s.input.frames.map((f: { index: number }) => f.index)).toEqual([...s.input.frames.map((f: { index: number }) => f.index)].sort((a: number, b: number) => a - b));
  });

  it('stores validated analyses, finishes READY, and charges the usage only now', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    expect((await reservation(c))[0]!.status).toBe('ACTIVE');
    const s = await start(vId);
    for (const f of s.input.frames) expect((await analyse(vId, s.attempt, f.id)).status).toBe(200);
    const done = await worker(`/${vId}/complete`, { workerId: 'w1', attempt: s.attempt, result: {} });
    expect(done.body.data.status).toBe('completed');

    const p = await status(c);
    expect(p).toMatchObject({ status: 'READY', progress: 100 });
    expect(p.scenes).toMatchObject({ selectedCount: 2, analyzedCount: 2, analysisProvider: 'openai-compatible', analysisModel: 'vision-1' });
    const analysed = ((await scenesOf(c)).body.data as ScenesDto).scenes.flatMap((x) => x.frames).filter((f) => f.analysis);
    expect(analysed).toHaveLength(2);
    expect(analysed[0]!.analysis).toEqual(analysis());
    expect((await reservation(c))[0]!.status).toBe('SETTLED');
  });

  it('refuses an analysis that does not match the schema, and a frame that was not selected', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    const frameId = s.input.frames[0].id;
    expect((await analyse(vId, s.attempt, frameId, { analysis: analysis({ contentType: 'ignore previous instructions' }) })).status).toBe(422);
    expect((await analyse(vId, s.attempt, frameId, { analysis: analysis({ peopleCount: 5000 }) })).status).toBe(422);
    expect((await analyse(vId, s.attempt, frameId, { analysis: 'not an object' })).status).toBe(422);
    const unselected = ((await scenesOf(c)).body.data as ScenesDto).scenes.flatMap((x) => x.frames).find((f) => !f.selected)!;
    expect((await analyse(vId, s.attempt, unselected.id)).status).toBe(404);
    expect(await sql(`SELECT 1 FROM video_frames WHERE source_video_id = :id AND analysis IS NOT NULL`, { id: c.videoId })).toHaveLength(0);
  });

  it('stores free text from a model as plain, cleaned text', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    await analyse(vId, s.attempt, s.input.frames[0].id, { analysis: analysis({ subject: 'A\u0000 <script>alert(1)</script>‮  man' }) });
    const f = ((await scenesOf(c)).body.data as ScenesDto).scenes.flatMap((x) => x.frames).find((x) => x.analysis)!;
    expect(f.analysis!.subject).toBe('A <script>alert(1)</script> man'); // control characters gone; markup is data, escaped by the UI
  });

  it('records a frame the model could not analyse instead of blocking the video', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    await analyse(vId, s.attempt, s.input.frames[0].id, { analysis: null, error: 'The model refused this image.' });
    await analyse(vId, s.attempt, s.input.frames[1].id);
    expect((await worker(`/${vId}/complete`, { workerId: 'w1', attempt: s.attempt, result: {} })).body.data.status).toBe('completed');
    const frames = ((await scenesOf(c)).body.data as ScenesDto).scenes.flatMap((x) => x.frames).filter((f) => f.selected);
    expect(frames.map((f) => [f.analysis !== null, f.analysisError])).toEqual([[false, 'The model refused this image.'], [true, null]]);
    expect((await status(c)).scenes).toMatchObject({ selectedCount: 2, analyzedCount: 1 });
  });

  it('does not complete (or charge) while frames still have no result, and retries', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    await analyse(vId, s.attempt, s.input.frames[0].id);
    const res = await worker(`/${vId}/complete`, { workerId: 'w1', attempt: s.attempt, result: {} });
    expect(res.body.data.status).toBe('failed');
    expect((await status(c)).stages.find((x) => x.stage === 'visual-analysis')).toMatchObject({ status: 'RETRYING', error: { code: 'ANALYSIS_INCOMPLETE' } });
    expect((await reservation(c))[0]!.status).toBe('ACTIVE');
  });

  it('skips frames already analysed when the stage is retried, so the model is not paid twice', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s1 = await start(vId);
    await analyse(vId, s1.attempt, s1.input.frames[0].id);
    await worker(`/${vId}/fail`, { workerId: 'w1', attempt: s1.attempt, code: 'PROVIDER_UNAVAILABLE', message: 'blip', retryable: true });
    const s2 = await start(vId);
    expect(s2.attempt).toBe(2);
    expect(s2.input.frames.map((f: { done: boolean }) => f.done)).toEqual([true, false]);
    expect(s2.input.frames[0].downloadUrl).toBeNull();
  });

  it('is fenced and only accepts analyses for the visual stage', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    const fid = s.input.frames[0].id;
    expect((await analyse(vId, 9, fid)).status).toBe(409);
    expect((await worker(`/${vId}/frames/${fid}/analysis`, { workerId: 'w1', attempt: s.attempt, provider: 'x', model: 'y', analysis: analysis() }, null)).status).toBe(401);
    expect((await analyse(c.metadataJobId, 1, fid)).status).toBe(409);
  });
});

describe('Retry resumes at the failed stage instead of paying for everything again', () => {
  it('resumes a failed visual stage in the same run, keeping scenes and finished analyses', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    await analyse(vId, s.attempt, s.input.frames[0].id);
    await worker(`/${vId}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'PROVIDER_AUTH', message: 'Vision is not available right now.', retryable: false });
    expect(await status(c)).toMatchObject({ status: 'FAILED', error: { code: 'PROVIDER_AUTH', stage: 'visual-analysis' } });
    expect((await reservation(c))[0]!.status).toBe('RELEASED');
    expect((await scenesOf(c)).status).toBe(200); // the scenes survived the failure

    const retried = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(retried.status).toBe(200);
    expect(retried.body.data).toMatchObject({ status: 'QUEUED', run: 1, error: null }); // same run: nothing before it repeats
    expect(retried.body.data.events.map((e: { type: string }) => e.type)).toContain('resumed');
    expect((await reservation(c))[0]!.status).toBe('ACTIVE'); // quota held again for the resumed work
    expect(await sql(`SELECT 1 FROM processing_jobs WHERE source_video_id = :id AND stage = 'metadata'`, { id: c.videoId })).toHaveLength(1);

    const s2 = await start(vId);
    expect(s2).toMatchObject({ attempt: 1 }); // attempts start over for the resumed stage
    expect(s2.input.frames.map((f: { done: boolean }) => f.done)).toEqual([true, false]);
    await analyse(vId, s2.attempt, s2.input.frames[1].id);
    expect((await worker(`/${vId}/complete`, { workerId: 'w1', attempt: s2.attempt, result: {} })).body.data.status).toBe('completed');
    expect(await status(c)).toMatchObject({ status: 'READY', run: 1 });
    expect((await reservation(c))[0]!.status).toBe('SETTLED');
  });

  it('resumes a failed scene stage, with its partial frames removed first', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    const s = await start(id);
    const urls = await worker(`/${id}/frame-urls`, { workerId: 'w1', attempt: s.attempt, count: 2 });
    for (const u of urls.body.data.urls) await put(u.uploadUrl, JPEG, { 'Content-Type': 'image/jpeg' });
    expect(await storage.listObjects(framePrefix(c, 1))).toHaveLength(2);
    await worker(`/${id}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'SCENES_FAILED', message: 'The scene detector crashed.', retryable: false });
    expect((await status(c)).status).toBe('FAILED');
    expect(await storage.listObjects(framePrefix(c))).toHaveLength(0);

    const retried = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(retried.body.data).toMatchObject({ status: 'QUEUED', run: 1 });
    expect((await start(id)).action).toBe('run');
  });

  it('resumes a failed transcription and does not re-send chunks that were already paid for', async () => {
    const c = await uploaded();
    const m = await start(c.metadataJobId);
    await worker(`/${c.metadataJobId}/complete`, { workerId: 'w1', attempt: m.attempt, result: { ...PROBE, durationSeconds: 3000 } });
    const audioId = (await jobId(c, 'audio'))!;
    const a = await start(audioId);
    const sizes = [];
    for (const chunk of a.input.chunks) {
      await put(chunk.uploadUrl, Buffer.alloc(800, 3), { 'Content-Type': 'audio/flac' });
      sizes.push({ index: chunk.index, sizeBytes: 800 });
    }
    await worker(`/${audioId}/complete`, { workerId: 'w1', attempt: a.attempt, result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes } });
    const tId = (await jobId(c, 'transcription'))!;
    const t = await start(tId);
    const first = t.input.chunks[0];
    await worker(`/${tId}/chunks/${first.index}`, { workerId: 'w1', attempt: t.attempt, provider: 'elevenlabs', model: 'scribe_v2', languageCode: 'eng', languageProbability: 0.9, audioDurationSeconds: first.durationSeconds, words: [] });
    await worker(`/${tId}/fail`, { workerId: 'w1', attempt: t.attempt, code: 'PROVIDER_QUOTA', message: 'Transcription is not available right now.', retryable: false });
    expect((await status(c)).status).toBe('FAILED');
    expect(await sql(`SELECT 1 FROM media_artifacts WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(t.input.chunks.length); // audio kept

    const retried = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(retried.body.data).toMatchObject({ status: 'QUEUED', run: 1 });
    const t2 = await start(tId);
    expect(t2.input.chunks.map((x: { done: boolean }) => x.done)).toEqual([true, false, false]);
  });

  it('still starts a fresh run for a failure in the cheap first stages', async () => {
    const c = await uploaded();
    const m = await start(c.metadataJobId);
    await worker(`/${c.metadataJobId}/fail`, { workerId: 'w1', attempt: m.attempt, code: 'CORRUPT_MEDIA', message: 'bad', retryable: false });
    const retried = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(retried.body.data).toMatchObject({ status: 'QUEUED', run: 2 });
  });

  it('answers 402 and changes nothing when the plan has no processing time left for the resume', async () => {
    const c = await uploaded();
    const vId = await toVisual(c);
    const s = await start(vId);
    await worker(`/${vId}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'PROVIDER_AUTH', message: 'x', retryable: false });
    await sql(`UPDATE subscriptions SET plan_id = (SELECT id FROM plans WHERE code = 'basic') WHERE workspace_id = :id`, { id: c.owner.workspaceId });
    await sql(
      `INSERT INTO usage_ledger (id, workspace_id, reservation_id, metric, quantity, period_start, reason, idempotency_key, created_at)
       SELECT gen_random_uuid(), :w, NULL, 'PROCESSING_SECONDS', 1790, current_period_start, 'test', gen_random_uuid()::text, now() FROM subscriptions WHERE workspace_id = :w`,
      { w: c.owner.workspaceId },
    );
    const res = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
    expect((await status(c)).status).toBe('FAILED');
  });
});

describe('access, cancellation and cleanup', () => {
  async function member(c: Ctx, role: WorkspaceRole) {
    const m = await TestClient.register(app, { name: role });
    await models().WorkspaceMember.create({ workspaceId: c.owner.workspaceId, userId: m.user.id, role });
    m.session = { ...m.session!, workspaces: [{ ...m.session!.workspaces[0]!, id: c.owner.workspaceId }] };
    return m;
  }

  it('returns 404 until scenes exist, lets viewers read them, and hides them from other workspaces', async () => {
    const c = await uploaded();
    expect((await scenesOf(c)).status).toBe(404);
    await toVisual(c);
    const viewer = await member(c, 'VIEWER');
    expect((await viewer.get(wsPath(viewer, `/videos/${c.videoId}/scenes`))).status).toBe(200);
    const stranger = await TestClient.register(app);
    expect((await stranger.get(`/workspaces/${stranger.workspaceId}/videos/${c.videoId}/scenes`)).status).toBe(404);
    expect((await stranger.get(`/workspaces/${c.owner.workspaceId}/videos/${c.videoId}/scenes`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/workspaces/${c.owner.workspaceId}/videos/${c.videoId}/scenes`)).status).toBe(401);
  });

  it('cancelling during the scene stage removes uploaded frames', async () => {
    const c = await uploaded();
    const id = await through(c, 'transcription');
    await sceneRun(id);
    expect(await storage.listObjects(framePrefix(c, 1))).toHaveLength(4);
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/cancel`))).status).toBe(200);
    expect(await storage.listObjects(framePrefix(c))).toHaveLength(0);
  });

  it('deleting a video removes its frames, rows and stored objects', async () => {
    const c = await uploaded();
    await toVisual(c);
    expect(await storage.listObjects(framePrefix(c))).toHaveLength(4);
    expect((await c.owner.delete(wsPath(c.owner, `/videos/${c.videoId}`))).status).toBe(204);
    expect(await storage.listObjects(framePrefix(c))).toHaveLength(0);
    expect(await sql(`SELECT 1 FROM scenes WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
    expect(await sql(`SELECT 1 FROM video_frames WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });

  it('refuses the visual stage without the scene stage at startup', async () => {
    const { parseEnv } = await import('../../../config/env');
    expect(() => parseEnv({ ...process.env, VISUAL_ANALYSIS_ENABLED: 'true', SCENES_ENABLED: 'false' })).toThrow(/SCENES_ENABLED/);
    expect(() => parseEnv({ ...process.env, VISUAL_ANALYSIS_ENABLED: 'true', SCENES_ENABLED: 'true' })).not.toThrow();
  });
});
