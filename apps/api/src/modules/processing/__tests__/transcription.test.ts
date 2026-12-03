import { QueryTypes } from 'sequelize';
import request from 'supertest';
import type { TranscriptDto, VideoProcessingDto, WorkspaceRole } from '@clipo/shared-types';
import { getEnv } from '../../../config/env';
import { getSequelize } from '../../../database/sequelize';
import { S3StorageProvider } from '../../../integrations/storage/s3.storage';
import { buildTestApp, closeDb, createProject, fakeVideo, models, put, TestClient, uploadVideo, wsPath } from '../../../../test/helpers';

/** The pipeline with the transcription stage on (the default test app has it off, like a default install). */
const app = buildTestApp({ TRANSCRIPTION_ENABLED: true, AUDIO_CHUNK_SECONDS: 1200, AUDIO_CHUNK_OVERLAP_SECONDS: 4 });
const storage = new S3StorageProvider(getEnv());
const TOKEN = process.env.INTERNAL_API_TOKEN!;
afterAll(closeDb);

const sql = <T extends object>(query: string, replacements: Record<string, unknown> = {}) =>
  getSequelize().query<T>(query, { replacements, type: QueryTypes.SELECT });
const worker = (path: string, body: object, token: string | null = TOKEN) => {
  const req = request(app).post(`/internal/v1/jobs${path}`);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};

const PROBE = {
  durationSeconds: 3_000,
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

interface Ctx {
  owner: TestClient;
  projectId: string;
  videoId: string;
  metadataJobId: string;
}
interface Chunk {
  index: number;
  startSeconds: number;
  durationSeconds: number;
  downloadUrl: string | null;
  done: boolean;
}

async function uploaded(): Promise<Ctx> {
  const owner = await TestClient.register(app);
  const project = await createProject(owner);
  const { video } = await uploadVideo(owner, project.id, fakeVideo(2_000));
  const [job] = await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = 'metadata'`, { id: video.id });
  return { owner, projectId: project.id, videoId: video.id, metadataJobId: job!.id };
}

const jobId = async (c: Ctx, stage: string) =>
  (await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = :stage ORDER BY run DESC LIMIT 1`, { id: c.videoId, stage }))[0]?.id;

async function start(id: string, workerId = 'w1') {
  const res = await worker(`/${id}/start`, { workerId });
  expect(res.status).toBe(200);
  return res.body.data;
}

/** Runs metadata then audio like the real workers; returns the transcription job id. */
async function untilTranscription(c: Ctx, probe: object = PROBE): Promise<string> {
  const m = await start(c.metadataJobId);
  expect((await worker(`/${c.metadataJobId}/complete`, { workerId: 'w1', attempt: m.attempt, result: probe })).status).toBe(200);
  const audioId = (await jobId(c, 'audio'))!;
  const a = await start(audioId);
  const sizes: { index: number; sizeBytes: number }[] = [];
  for (const chunk of a.input.chunks) {
    const bytes = Buffer.alloc(800 + chunk.index, chunk.index + 1);
    expect((await put(chunk.uploadUrl, bytes, { 'Content-Type': 'audio/flac' })).status).toBe(200);
    sizes.push({ index: chunk.index, sizeBytes: bytes.length });
  }
  const done = await worker(`/${audioId}/complete`, {
    workerId: 'w1',
    attempt: a.attempt,
    result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes },
  });
  expect(done.status).toBe(200);
  return (await jobId(c, 'transcription'))!;
}

/** What a recogniser hears in a chunk: every word of the ground truth that lies fully inside that audio. */
function hear(chunk: Chunk, truth: { t: string; s: number; e: number }[], speaker: string | null = 'speaker_0') {
  const end = chunk.startSeconds + chunk.durationSeconds;
  return truth
    .filter((w) => w.s >= chunk.startSeconds && w.e <= end)
    .map((w) => ({ t: w.t, s: round(w.s - chunk.startSeconds), e: round(w.e - chunk.startSeconds), c: 0.95, ...(speaker ? { sp: speaker } : {}) }));
}
const round = (n: number) => Math.round(n * 1000) / 1000;
const groundTruth = (duration: number) => Array.from({ length: Math.floor(duration) }, (_, i) => ({ t: `w${i}`, s: i, e: i + 0.6 }));

const chunkBody = (attempt: number, chunk: Chunk, words: object[], extra: object = {}) => ({
  workerId: 'w1',
  attempt,
  provider: 'elevenlabs',
  model: 'scribe_v2',
  languageCode: 'eng',
  languageProbability: 0.98,
  audioDurationSeconds: chunk.durationSeconds,
  words,
  ...extra,
});
const submit = (id: string, attempt: number, chunk: Chunk, words: object[], extra?: object) =>
  worker(`/${id}/chunks/${chunk.index}`, chunkBody(attempt, chunk, words, extra));

const status = async (c: Ctx): Promise<VideoProcessingDto> => (await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/processing`))).body.data;
const transcript = async (c: Ctx, query = ''): Promise<request.Response> => c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/transcript${query}`));

/** Full happy path to READY with the given chunk transcription. */
async function transcribed(c: Ctx, probe: object = PROBE, truthFor = groundTruth, speaker: string | null = 'speaker_0') {
  const id = await untilTranscription(c, probe);
  const s = await start(id);
  const truth = truthFor((probe as typeof PROBE).durationSeconds);
  for (const chunk of s.input.chunks as Chunk[]) {
    expect((await submit(id, s.attempt, chunk, hear(chunk, truth, speaker))).status).toBe(200);
  }
  const done = await worker(`/${id}/complete`, { workerId: 'w1', attempt: s.attempt, result: {} });
  return { id, started: s, truth, done };
}

describe('transcription is a pipeline stage after audio', () => {
  it('queues a transcription job (not READY) when audio extraction finishes, and keeps the quota held', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const p = await status(c);
    expect(p.status).toBe('PROCESSING');
    expect(p.stages.map((s) => [s.stage, s.status])).toEqual([
      ['metadata', 'COMPLETED'],
      ['audio', 'COMPLETED'],
      ['transcription', 'QUEUED'],
    ]);
    expect(p.progress).toBe(33); // (metadata 5 + audio 15) of 60 weight units without scenes
    const [msg] = await sql<{ topic: string; status: string }>(`SELECT topic, status FROM outbox_events WHERE aggregate_id = :id`, { id });
    expect(msg).toMatchObject({ topic: 'transcription', status: 'PENDING' });
    const [r] = await sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` });
    expect(r!.status).toBe('ACTIVE'); // settled only after the transcript exists
  });

  it('plans overlapping audio chunks whose owned ranges tile the video', async () => {
    const c = await uploaded();
    await untilTranscription(c);
    const audio = (await status(c)).audio;
    expect(audio.map((a) => [a.startSeconds, a.durationSeconds, a.ownedStartSeconds, a.ownedEndSeconds])).toEqual([
      [0, 1204, 0, 1200],
      [1196, 1208, 1200, 2400],
      [2396, 604, 2400, 3000],
    ]);
  });

  it('hands the worker a download URL per chunk that serves the real audio', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    expect(s).toMatchObject({ action: 'run', stage: 'transcription' });
    expect(s.input.chunks).toHaveLength(3);
    for (const chunk of s.input.chunks as Chunk[]) {
      expect(chunk.done).toBe(false);
      const res = await fetch(chunk.downloadUrl!);
      expect(res.status).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBe(800 + chunk.index);
    }
  });
});

describe('the happy path', () => {
  it('stores every word exactly once on the original timeline, settles usage, and goes READY', async () => {
    const c = await uploaded();
    const { done, truth } = await transcribed(c);
    expect(done.status).toBe(200);
    expect(done.body.data.status).toBe('completed');

    const p = await status(c);
    expect(p).toMatchObject({ status: 'READY', progress: 100, error: null });
    expect(p.transcript).toMatchObject({ language: 'eng', wordCount: 3000, provider: 'elevenlabs', model: 'scribe_v2', durationSeconds: 3000 });
    expect(p.events.map((e) => e.type)).toEqual(['queued', 'started', 'completed', 'started', 'completed', 'started', 'completed']);

    const all: TranscriptDto['segments'] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const res = await transcript(c, `?offset=${offset}&limit=40`);
      expect(res.status).toBe(200);
      all.push(...res.body.data.segments);
      offset = res.body.data.nextOffset;
    }
    const words = all.flatMap((s) => s.words);
    expect(words.map((w) => w.t)).toEqual(truth.map((w) => w.t)); // none missing, none doubled, in order
    words.forEach((w, i) => {
      expect(w.s).toBeCloseTo(truth[i]!.s, 3); // offsets applied exactly
      expect(w.e).toBeCloseTo(truth[i]!.e, 3);
    });
    expect(all.map((s) => s.index)).toEqual(all.map((_, i) => i));

    const [r] = await sql<{ status: string; settled_quantity: string }>(`SELECT status, settled_quantity FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` });
    expect(r).toMatchObject({ status: 'SETTLED', settled_quantity: '3000' });
    // Raw per-chunk rows are gone once merged.
    expect(await sql(`SELECT 1 FROM transcript_chunks WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });

  it('pages the transcript and reports where to continue', async () => {
    const c = await uploaded();
    await transcribed(c);
    const first = (await transcript(c, '?limit=5')).body.data as TranscriptDto;
    expect(first.segments).toHaveLength(5);
    expect(first.nextOffset).toBe(5);
    expect(first.summary.segmentCount).toBeGreaterThan(5);
    const last = (await transcript(c, `?offset=${first.summary.segmentCount - 1}&limit=500`)).body.data as TranscriptDto;
    expect(last.segments).toHaveLength(1);
    expect(last.nextOffset).toBeNull();
    expect((await transcript(c, '?limit=9999')).status).toBe(422);
    expect((await transcript(c, '?offset=-1')).status).toBe(422);
  });

  it('exports text, SRT and WebVTT as downloads', async () => {
    const c = await uploaded();
    await transcribed(c);
    for (const [format, contentType, starts] of [
      ['txt', 'text/plain', '[0:00]'],
      ['srt', 'application/x-subrip', '1\n00:00:00,000 --> '],
      ['vtt', 'text/vtt', 'WEBVTT\n\n00:00:00.000 --> '],
    ] as const) {
      const res = await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/transcript/export?format=${format}`));
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain(contentType);
      expect(res.headers['content-disposition']).toMatch(new RegExp(`attachment; filename="clip\\.${format}"`));
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.text.startsWith(starts)).toBe(true);
    }
    expect((await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/transcript/export?format=exe`))).status).toBe(422);
  });

  it('labels speakers when the audio went out as one chunk', async () => {
    const c = await uploaded();
    await transcribed(c, { ...PROBE, durationSeconds: 100 }, groundTruth);
    const t = (await transcript(c)).body.data as TranscriptDto;
    expect(t.summary).toMatchObject({ speakerLabels: true, speakerCount: 1 });
    expect(new Set(t.segments.map((s) => s.speaker))).toEqual(new Set(['Speaker 1']));
  });

  it('does NOT label speakers across several chunks, since each provider call numbers them separately', async () => {
    const c = await uploaded();
    await transcribed(c); // 3 chunks
    const t = (await transcript(c)).body.data as TranscriptDto;
    expect(t.summary).toMatchObject({ speakerLabels: false, speakerCount: 0 });
    expect(t.segments.every((s) => s.speaker === null)).toBe(true);
  });

  it('records a video with no speech as an empty transcript, not a failure', async () => {
    const c = await uploaded();
    const { done } = await transcribed(c, { ...PROBE, durationSeconds: 60 }, () => []);
    expect(done.body.data.status).toBe('completed');
    expect((await status(c)).status).toBe('READY');
    const t = (await transcript(c)).body.data as TranscriptDto;
    expect(t.summary.wordCount).toBe(0);
    expect(t.segments).toEqual([]);
    expect(t.nextOffset).toBeNull();
    const events = (await status(c)).events.map((e) => e.message);
    expect(events).toContain('Transcribed: no speech was detected');
  });

  it('returns 404 until a transcript exists', async () => {
    const c = await uploaded();
    expect((await transcript(c)).status).toBe(404);
    expect((await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/transcript/export`))).status).toBe(404);
  });
});

describe('retries do not pay twice', () => {
  it('skips chunks that were already transcribed when the job is retried', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s1 = await start(id);
    const chunks = s1.input.chunks as Chunk[];
    const truth = groundTruth(3000);
    expect((await submit(id, s1.attempt, chunks[0]!, hear(chunks[0]!, truth))).status).toBe(200);
    const failed = await worker(`/${id}/fail`, { workerId: 'w1', attempt: s1.attempt, code: 'PROVIDER_UNAVAILABLE', message: 'blip', retryable: true });
    expect(failed.body.data.retry).toBe(true);

    const s2 = await start(id);
    expect(s2.attempt).toBe(2);
    const second = s2.input.chunks as Chunk[];
    expect(second.map((x) => x.done)).toEqual([true, false, false]);
    expect(second[0]!.downloadUrl).toBeNull(); // no URL for finished work: nothing to send again
    for (const chunk of second.filter((x) => !x.done)) await submit(id, 2, chunk, hear(chunk, truth));
    expect((await worker(`/${id}/complete`, { workerId: 'w1', attempt: 2, result: {} })).body.data.status).toBe('completed');
    const t = (await transcript(c, '?limit=500')).body.data as TranscriptDto;
    expect(t.summary.wordCount).toBe(3000);
  });

  it('overwrites a chunk submitted twice instead of duplicating it', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    const chunks = s.input.chunks as Chunk[];
    const truth = groundTruth(3000);
    for (const chunk of chunks) await submit(id, s.attempt, chunk, hear(chunk, truth));
    await submit(id, s.attempt, chunks[1]!, hear(chunks[1]!, truth)); // again
    expect(await sql(`SELECT 1 FROM transcript_chunks WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(3);
    await worker(`/${id}/complete`, { workerId: 'w1', attempt: s.attempt, result: {} });
    expect(((await transcript(c, '?limit=500')).body.data as TranscriptDto).summary.wordCount).toBe(3000);
  });

  it('does not charge, and retries, when completion arrives before every chunk', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    const chunks = s.input.chunks as Chunk[];
    await submit(id, s.attempt, chunks[0]!, hear(chunks[0]!, groundTruth(3000)));
    const res = await worker(`/${id}/complete`, { workerId: 'w1', attempt: s.attempt, result: {} });
    expect(res.body.data.status).toBe('failed');
    const p = await status(c);
    expect(p.status).toBe('PROCESSING');
    expect(p.stages[2]).toMatchObject({ status: 'RETRYING', error: { code: 'CHUNKS_MISSING' } });
    expect(p.transcript).toBeNull();
    const [r] = await sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` });
    expect(r!.status).toBe('ACTIVE');
  });

  it('releases quota when the stage fails for good, and keeps the paid-for chunk so Retry can resume', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    await submit(id, s.attempt, (s.input.chunks as Chunk[])[0]!, []);
    await worker(`/${id}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'PROVIDER_REJECTED', message: 'The speech service rejected this audio.', retryable: false });
    const p = await status(c);
    expect(p).toMatchObject({ status: 'FAILED', error: { code: 'PROVIDER_REJECTED', stage: 'transcription' } });
    const [r] = await sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE idempotency_key = :k`, { k: `ingest:${c.videoId}:1` });
    expect(r!.status).toBe('RELEASED');
    // The chunk that was already transcribed (and billed by the provider) is kept for the resume.
    expect(await sql(`SELECT 1 FROM transcript_chunks WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(1);
    expect((await transcript(c)).status).toBe(404);
  });

  it('starts a retried run from a clean slate', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    await submit(id, s.attempt, (s.input.chunks as Chunk[])[0]!, []);
    await sql(`UPDATE processing_jobs SET status = 'FAILED' WHERE source_video_id = :id`, { id: c.videoId });
    await sql(`UPDATE source_videos SET processing_status = 'FAILED' WHERE id = :id`, { id: c.videoId });
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`))).status).toBe(200);
    expect(await sql(`SELECT 1 FROM transcript_chunks WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });
});

describe('what a worker may submit', () => {
  it('rejects words the audio cannot contain, or out of order, and stores nothing', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    const chunk = (s.input.chunks as Chunk[])[0]!;
    const beyond = await submit(id, s.attempt, chunk, [{ t: 'late', s: chunk.durationSeconds + 50, e: chunk.durationSeconds + 51, c: 1 }]);
    expect(beyond.status).toBe(422);
    expect(beyond.body.error.code).toBe('INVALID_TRANSCRIPT');
    const unordered = await submit(id, s.attempt, chunk, [{ t: 'b', s: 5, e: 5.5, c: 1 }, { t: 'a', s: 1, e: 1.5, c: 1 }]);
    expect(unordered.status).toBe(422);
    const malformed = await worker(`/${id}/chunks/0`, { workerId: 'w1', attempt: s.attempt, words: 'nope' });
    expect(malformed.status).toBe(422);
    expect(await sql(`SELECT 1 FROM transcript_chunks WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });

  it('is fenced like every other worker call', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    const chunk = (s.input.chunks as Chunk[])[0]!;
    expect((await worker(`/${id}/chunks/0`, chunkBody(s.attempt, chunk, []), null)).status).toBe(401);
    expect((await worker(`/${id}/chunks/0`, { ...chunkBody(s.attempt, chunk, []), workerId: 'intruder' })).status).toBe(409);
    expect((await worker(`/${id}/chunks/0`, chunkBody(9, chunk, []))).status).toBe(409);
    expect((await worker(`/${id}/chunks/99`, chunkBody(s.attempt, chunk, []))).status).toBe(404);
  });

  it('only accepts chunks for the transcription stage', async () => {
    const c = await uploaded();
    const s = await start(c.metadataJobId);
    const res = await worker(`/${c.metadataJobId}/chunks/0`, chunkBody(s.attempt, { index: 0, startSeconds: 0, durationSeconds: 10, downloadUrl: null, done: false }, []));
    expect(res.status).toBe(409);
  });

  it('refuses chunks after the job was cancelled', async () => {
    const c = await uploaded();
    const id = await untilTranscription(c);
    const s = await start(id);
    expect((await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/cancel`))).status).toBe(200);
    expect((await submit(id, s.attempt, (s.input.chunks as Chunk[])[0]!, [])).status).toBe(409);
    expect(await sql(`SELECT 1 FROM transcript_chunks WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });
});

describe('access and cleanup', () => {
  async function team(c: Ctx, role: WorkspaceRole) {
    const m = await TestClient.register(app, { name: role });
    await models().WorkspaceMember.create({ workspaceId: c.owner.workspaceId, userId: m.user.id, role });
    m.session = { ...m.session!, workspaces: [{ ...m.session!.workspaces[0]!, id: c.owner.workspaceId }] };
    return m;
  }

  it('lets any member read it and hides it from other workspaces', async () => {
    const c = await uploaded();
    await transcribed(c);
    const viewer = await team(c, 'VIEWER');
    expect((await viewer.get(wsPath(viewer, `/videos/${c.videoId}/transcript`))).status).toBe(200);
    const stranger = await TestClient.register(app);
    const path = `/workspaces/${stranger.workspaceId}/videos/${c.videoId}/transcript`;
    expect((await stranger.get(path)).status).toBe(404);
    expect((await stranger.get(`${path}/export?format=srt`)).status).toBe(404);
    // Asking through the owner's workspace id as a non-member is also a 404.
    expect((await stranger.get(`/workspaces/${c.owner.workspaceId}/videos/${c.videoId}/transcript`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/workspaces/${c.owner.workspaceId}/videos/${c.videoId}/transcript`)).status).toBe(401);
  });

  it('removes the transcript with the video', async () => {
    const c = await uploaded();
    await transcribed(c);
    expect((await c.owner.delete(wsPath(c.owner, `/videos/${c.videoId}`))).status).toBe(204);
    expect(await sql(`SELECT 1 FROM transcripts WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
    expect(await sql(`SELECT 1 FROM transcript_segments WHERE workspace_id = :id`, { id: c.owner.workspaceId })).toHaveLength(0);
    const prefix = `workspaces/${c.owner.workspaceId}/projects/${c.projectId}/audio/${c.videoId}/`;
    expect(await storage.listObjects(prefix)).toHaveLength(0);
  });

  it('keeps the old default: with transcription off a video is READY after audio extraction', async () => {
    const off = buildTestApp({ TRANSCRIPTION_ENABLED: false });
    const owner = await TestClient.register(off);
    const project = await createProject(owner);
    const { video } = await uploadVideo(owner, project.id, fakeVideo(2_000));
    const [job] = await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id`, { id: video.id });
    const post = (path: string, body: object) => request(off).post(`/internal/v1/jobs${path}`).set('Authorization', `Bearer ${TOKEN}`).send(body);
    const m = (await post(`/${job!.id}/start`, { workerId: 'w' })).body.data;
    await post(`/${job!.id}/complete`, { workerId: 'w', attempt: m.attempt, result: { ...PROBE, durationSeconds: 30 } });
    const [audio] = await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = 'audio'`, { id: video.id });
    const a = (await post(`/${audio!.id}/start`, { workerId: 'w' })).body.data;
    const sizes = [];
    for (const chunk of a.input.chunks) {
      await put(chunk.uploadUrl, Buffer.alloc(600, 1), { 'Content-Type': 'audio/flac' });
      sizes.push({ index: chunk.index, sizeBytes: 600 });
    }
    expect(a.input.chunks).toHaveLength(1);
    await post(`/${audio!.id}/complete`, { workerId: 'w', attempt: a.attempt, result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes } });
    const p = (await owner.get(wsPath(owner, `/videos/${video.id}/processing`))).body.data as VideoProcessingDto;
    expect(p.status).toBe('READY');
    expect(p.stages.map((s) => s.stage)).toEqual(['metadata', 'audio']);
    expect(await sql(`SELECT 1 FROM processing_jobs WHERE source_video_id = :id AND stage = 'transcription'`, { id: video.id })).toHaveLength(0);
  });
});
