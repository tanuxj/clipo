import { QueryTypes } from 'sequelize';
import request from 'supertest';
import type { HighlightsDto, VideoProcessingDto, WorkspaceRole } from '@clipo/shared-types';
import { getSequelize } from '../../../database/sequelize';
import { buildTestApp, closeDb, createProject, fakeVideo, models, put, TestClient, uploadVideo, wsPath } from '../../../../test/helpers';

/**
 * Transcription + highlights. 100 s of speech in 10 one-sentence segments, and small windows so two of them are needed:
 * window 0 = segments 0-5, window 1 = segments 5-9.
 */
const app = buildTestApp({
  TRANSCRIPTION_ENABLED: true,
  HIGHLIGHTS_ENABLED: true,
  HIGHLIGHT_MIN_SECONDS: 20,
  HIGHLIGHT_MAX_SECONDS: 60,
  HIGHLIGHT_WINDOW_SECONDS: 60,
  HIGHLIGHT_WINDOW_OVERLAP_SECONDS: 10,
  HIGHLIGHT_MAX_CANDIDATES: 10,
});
const TOKEN = process.env.INTERNAL_API_TOKEN!;
afterAll(closeDb);

const sql = <T extends object>(query: string, replacements: Record<string, unknown> = {}) => getSequelize().query<T>(query, { replacements, type: QueryTypes.SELECT });
const post = (path: string, body: object, token: string | null = TOKEN) => {
  const req = request(app).post(`/internal/v1/jobs${path}`);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};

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

/** Segment i is "Sentence i explains point i about growth and focus today." spoken between i*10 and i*10+8.9 s. */
const sentence = (i: number) => `Sentence ${i} explains point ${i} about growth and focus today.`.split(' ');
const WORDS = Array.from({ length: 10 }, (_, i) =>
  sentence(i).map((t, j) => ({ t, s: i * 10 + j * 0.9, e: i * 10 + j * 0.9 + 0.8, c: 0.99 })),
).flat();

interface Ctx {
  owner: TestClient;
  videoId: string;
  metadataJobId: string;
}

async function uploaded(words: object[] = WORDS): Promise<Ctx & { words: object[] }> {
  const owner = await TestClient.register(app);
  const project = await createProject(owner);
  const { video } = await uploadVideo(owner, project.id, fakeVideo(2_000));
  const [job] = await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = 'metadata'`, { id: video.id });
  return { owner, videoId: video.id, metadataJobId: job!.id, words };
}

const jobId = async (c: Ctx, stage: string) =>
  (await sql<{ id: string }>(`SELECT id FROM processing_jobs WHERE source_video_id = :id AND stage = :stage ORDER BY run DESC LIMIT 1`, { id: c.videoId, stage }))[0]?.id;

async function start(id: string, workerId = 'w1') {
  const res = await post(`/${id}/start`, { workerId });
  expect(res.status).toBe(200);
  return res.body.data;
}

/** metadata -> audio -> transcription, exactly as the real workers do it; returns the highlights job id. */
async function toHighlights(c: Ctx & { words?: object[] }): Promise<string> {
  const m = await start(c.metadataJobId);
  expect((await post(`/${c.metadataJobId}/complete`, { workerId: 'w1', attempt: m.attempt, result: PROBE })).status).toBe(200);
  const audioId = (await jobId(c, 'audio'))!;
  const a = await start(audioId);
  const sizes: { index: number; sizeBytes: number }[] = [];
  for (const chunk of a.input.chunks) {
    const bytes = Buffer.alloc(800, 3);
    expect((await put(chunk.uploadUrl, bytes, { 'Content-Type': 'audio/flac' })).status).toBe(200);
    sizes.push({ index: chunk.index, sizeBytes: bytes.length });
  }
  expect((await post(`/${audioId}/complete`, { workerId: 'w1', attempt: a.attempt, result: { format: 'flac', sampleRate: 16_000, channels: 1, chunks: sizes } })).status).toBe(200);
  const tId = (await jobId(c, 'transcription'))!;
  const t = await start(tId);
  for (const chunk of t.input.chunks) {
    const body = { workerId: 'w1', attempt: t.attempt, provider: 'elevenlabs', model: 'scribe_v2', languageCode: 'eng', languageProbability: 0.9, audioDurationSeconds: chunk.durationSeconds, words: c.words ?? WORDS };
    expect((await post(`/${tId}/chunks/${chunk.index}`, body)).status).toBe(200);
  }
  expect((await post(`/${tId}/complete`, { workerId: 'w1', attempt: t.attempt, result: {} })).status).toBe(200);
  return (await jobId(c, 'highlights'))!;
}

const scores = (n = 8, extra: object = {}) => ({
  hook: { score: n, reason: 'opens strongly' },
  emotion: { score: n, reason: 'warm' },
  information: { score: n, reason: 'useful' },
  context: { score: n, reason: 'complete' },
  storytelling: { score: n, reason: 'has an arc' },
  clarity: { score: n, reason: 'clear' },
  payoff: { score: n, reason: 'lands' },
  ...extra,
});
const proposal = (from: number, to: number, extra: object = {}) => ({
  startSegment: from,
  endSegment: to,
  title: `Moment ${from}-${to}`,
  hook: 'Here is the thing',
  summary: 'A self-contained point.',
  category: 'educational',
  quote: `Sentence ${from} explains point ${from} about growth`,
  scores: scores(),
  ...extra,
});
const submit = (id: string, attempt: number, index: number, proposals: object[] = [], extra: object = {}) =>
  post(`/${id}/windows/${index}`, { workerId: 'w1', attempt, provider: 'openai-compatible', model: 'llm-1', proposals, ...extra });
const finish = (id: string, attempt: number) => post(`/${id}/complete`, { workerId: 'w1', attempt, result: {} });

const status = async (c: Ctx): Promise<VideoProcessingDto> => (await c.owner.get(wsPath(c.owner, `/videos/${c.videoId}/processing`))).body.data;
const highlightsOf = (c: Ctx, who = c.owner) => who.get(`/workspaces/${c.owner.workspaceId}/videos/${c.videoId}/highlights`);
const reservation = (c: Ctx) => sql<{ status: string }>(`SELECT status FROM usage_reservations WHERE workspace_id = :w ORDER BY created_at DESC LIMIT 1`, { w: c.owner.workspaceId });

describe('the highlight stage is part of the pipeline when enabled', () => {
  it('queues a highlights job after transcription and holds the quota until it finishes', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const p = await status(c);
    expect(p.stages.map((s) => [s.stage, s.status])).toEqual([
      ['metadata', 'COMPLETED'],
      ['audio', 'COMPLETED'],
      ['transcription', 'COMPLETED'],
      ['highlights', 'QUEUED'],
    ]);
    expect(p.status).toBe('PROCESSING');
    const [msg] = await sql<{ topic: string }>(`SELECT topic FROM outbox_events WHERE aggregate_id = :id`, { id });
    expect(msg!.topic).toBe('highlights');
    expect((await reservation(c))[0]!.status).toBe('ACTIVE');
  });

  it('hands the worker the transcript in overlapping windows with the limits', async () => {
    const c = await uploaded();
    const s = await start(await toHighlights(c));
    expect(s).toMatchObject({ action: 'run', stage: 'highlights' });
    expect(s.input).toMatchObject({ minSeconds: 20, maxSeconds: 60, maxClips: 10, hasVisual: false });
    expect(s.input.windows).toHaveLength(2);
    const [w0, w1] = s.input.windows;
    expect(w0.segments.map((x: { i: number }) => x.i)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(w1.segments.map((x: { i: number }) => x.i)).toEqual([5, 6, 7, 8, 9]);
    expect(w0).toMatchObject({ index: 0, done: false, startSeconds: 0 });
    expect(w0.segments[2]).toMatchObject({ i: 2, text: 'Sentence 2 explains point 2 about growth and focus today.' });
    expect(w0.segments[2].start).toBeCloseTo(20, 2);
  });
});

describe('completing the highlight stage', () => {
  it('validates, scores and ranks what the model proposed, makes the video ready and settles the quota once', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    expect((await submit(id, s.attempt, 0, [proposal(0, 2, { scores: scores(6) }), proposal(3, 5, { scores: scores(9) })])).status).toBe(200);
    expect((await submit(id, s.attempt, 1, [proposal(6, 8, { scores: scores(7) })])).status).toBe(200);
    expect((await finish(id, s.attempt)).body.data.status).toBe('completed');

    const p = await status(c);
    expect(p).toMatchObject({ status: 'READY', progress: 100 });
    expect(p.highlights).toMatchObject({ candidateCount: 3, selectedCount: 0, scoringVersion: 'v1', model: 'llm-1', sectionCount: 2, failedSectionCount: 0, proposedCount: 3, note: null });
    expect(p.events.map((e) => e.message)).toContain('Found 3 highlights');
    expect((await reservation(c))[0]!.status).toBe('SETTLED');

    const res = await highlightsOf(c);
    expect(res.status).toBe(200);
    const body = res.body.data as HighlightsDto;
    expect(body.highlights.map((h) => [h.rank, h.title, h.score])).toEqual([
      [1, 'Moment 3-5', 90], // visual not judged: re-weighted over the other 90%
      [2, 'Moment 6-8', 70],
      [3, 'Moment 0-2', 60],
    ]);
    const top = body.highlights[0]!;
    expect(top).toMatchObject({ startSeconds: 30, durationSeconds: 28.9, status: 'SUGGESTED', category: 'educational' });
    expect(top.endSeconds).toBeCloseTo(58.9, 2);
    expect(top.excerpt).toContain('Sentence 3 explains point 3');
    expect(top.dimensions).toHaveLength(8);
    expect(top.dimensions.find((d) => d.dimension === 'visual')).toMatchObject({ score: null, weight: 10 });
    expect(top.dimensions.find((d) => d.dimension === 'hook')).toMatchObject({ score: 9, weight: 20, reason: 'opens strongly' });
  });

  it('checks every proposal against the real transcript and says why moments were dropped', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [
      proposal(0, 2), // good
      proposal(1, 3, { title: 'overlaps a better one', scores: scores(2) }), // near-duplicate of the first
      proposal(3, 3), // 8.9 s: too short
      proposal(2, 4, { title: 'made up', quote: 'the speaker revealed the secret recipe' }), // quote not in the transcript
      proposal(0, 9), // outside window 0
      { nonsense: true },
    ]);
    await submit(id, s.attempt, 1, []);
    await finish(id, s.attempt);
    const body = (await highlightsOf(c)).body.data as HighlightsDto;
    expect(body.highlights.map((h) => h.title)).toEqual(['Moment 0-2']);
    expect(body.summary).toMatchObject({ candidateCount: 1, proposedCount: 6, rejected: { duplicate_overlap: 1, too_short: 1, quote_not_found: 1, bad_range: 1, malformed: 1 } });
    expect(body.summary.note).toMatch(/Only 1 suitable moment was found/);
    expect(body.summary.note).toMatch(/quoted words that are not in the transcript/);
  });

  it('never trusts a time the model supplies', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [proposal(0, 2, { startSeconds: 500, endSeconds: 9999, score: 100, rank: 1, status: 'SELECTED' })]);
    await submit(id, s.attempt, 1);
    await finish(id, s.attempt);
    const h = ((await highlightsOf(c)).body.data as HighlightsDto).highlights[0]!;
    expect(h).toMatchObject({ startSeconds: 0, status: 'SUGGESTED', score: 80 });
    expect(h.endSeconds).toBeLessThan(30);
  });

  it('completes with an explanation, not an error, when the model finds nothing', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0);
    await submit(id, s.attempt, 1);
    expect((await finish(id, s.attempt)).body.data.status).toBe('completed');
    const p = await status(c);
    expect(p.status).toBe('READY');
    expect(p.events.map((e) => e.message)).toContain('No suitable highlights were found');
    expect(p.highlights).toMatchObject({ candidateCount: 0, note: expect.stringMatching(/No suitable moments were found/) });
    expect(((await highlightsOf(c)).body.data as HighlightsDto).highlights).toEqual([]);
  });

  it('explains a video with no speech', async () => {
    const c = await uploaded([]);
    const id = await toHighlights(c);
    const s = await start(id);
    expect(s.input.windows).toEqual([]);
    expect((await finish(id, s.attempt)).body.data.status).toBe('completed');
    expect((await status(c)).highlights!.note).toMatch(/no speech/i);
  });

  it('records a section the model could not answer for, and still finishes with the others', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [proposal(0, 2), proposal(3, 5)]);
    await submit(id, s.attempt, 1, [], { error: 'the answer was not valid JSON' });
    expect((await finish(id, s.attempt)).body.data.status).toBe('completed');
    const p = await status(c);
    expect(p.status).toBe('READY');
    expect(p.highlights).toMatchObject({ candidateCount: 2, sectionCount: 2, failedSectionCount: 1 });
    expect(p.highlights!.note).toMatch(/1 of 2 sections .* could not be analysed/);
  });

  it('fails retryably, charging nothing, when no section could be analysed at all', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [], { error: 'bad' });
    await submit(id, s.attempt, 1, [], { error: 'bad' });
    expect((await finish(id, s.attempt)).body.data.status).toBe('failed');
    expect((await sql<{ status: string; error_code: string }>(`SELECT status, error_code FROM processing_jobs WHERE id = :id`, { id }))[0]).toMatchObject({ status: 'RETRYING', error_code: 'HIGHLIGHTS_UNAVAILABLE' });
    expect((await reservation(c))[0]!.status).toBe('ACTIVE'); // not settled: the job will be retried
    expect(await sql(`SELECT 1 FROM highlight_candidates WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
  });

  it('refuses to complete while a section has no answer', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [proposal(0, 2)]);
    expect((await finish(id, s.attempt)).body.data.status).toBe('failed');
    expect((await sql<{ error_code: string }>(`SELECT error_code FROM processing_jobs WHERE id = :id`, { id }))[0]!.error_code).toBe('HIGHLIGHTS_INCOMPLETE');
    expect((await reservation(c))[0]!.status).toBe('ACTIVE');
  });
});

describe('the worker protocol for windows', () => {
  it('rejects bad input, strangers, the wrong stage and a bad token', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    expect((await submit(id, s.attempt, 2)).status).toBe(404); // only windows 0 and 1 exist
    expect((await post(`/${id}/windows/0`, { workerId: 'w1', attempt: s.attempt, provider: 'p', model: 'm', proposals: 'nope' })).status).toBe(422);
    expect((await post(`/${id}/windows/0`, { workerId: 'w1', attempt: s.attempt })).status).toBe(422);
    expect((await post(`/${id}/windows/abc`, { workerId: 'w1', attempt: s.attempt, provider: 'p', model: 'm', proposals: [] })).status).toBe(422);
    expect((await post(`/${id}/windows/0`, { workerId: 'intruder', attempt: s.attempt, provider: 'p', model: 'm', proposals: [] })).status).toBe(409);
    expect((await submit(id, s.attempt + 1, 0)).status).toBe(409);
    expect((await post(`/${id}/windows/0`, { workerId: 'w1', attempt: s.attempt, provider: 'p', model: 'm', proposals: [] }, null)).status).toBe(401);
    expect((await post(`/${c.metadataJobId}/windows/0`, { workerId: 'w1', attempt: 1, provider: 'p', model: 'm', proposals: [] })).status).toBe(409);
    const huge = [{ blob: 'x'.repeat(250_000) }];
    expect((await submit(id, s.attempt, 0, huge)).status).toBe(422);
  });

  it('keeps the latest answer for a window and replaces a recorded failure when it is redone', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [], { error: 'timeout' });
    await submit(id, s.attempt, 0, [proposal(0, 2)]);
    await submit(id, s.attempt, 1);
    await finish(id, s.attempt);
    expect((await status(c)).highlights).toMatchObject({ candidateCount: 1, failedSectionCount: 0 });
  });
});

describe('retrying', () => {
  it('resumes in the same run and does not ask the model again about answered sections', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [proposal(0, 2)]);
    await post(`/${id}/fail`, { workerId: 'w1', attempt: s.attempt, code: 'PROVIDER_AUTH', message: 'The highlight model is not available right now.', retryable: false });
    expect(await status(c)).toMatchObject({ status: 'FAILED', error: { code: 'PROVIDER_AUTH', stage: 'highlights' } });
    expect((await reservation(c))[0]!.status).toBe('RELEASED');

    const retried = await c.owner.post(wsPath(c.owner, `/videos/${c.videoId}/processing/retry`));
    expect(retried.status).toBe(200);
    expect(retried.body.data).toMatchObject({ status: 'QUEUED', run: 1 });
    expect(retried.body.data.events.map((e: { type: string }) => e.type)).toContain('resumed');
    expect((await reservation(c))[0]!.status).toBe('ACTIVE');

    const s2 = await start(id);
    const [w0, w1] = s2.input.windows;
    expect(w0).toMatchObject({ done: true, segments: [] }); // not sent again: nothing to pay for
    expect(w1.done).toBe(false);
    expect(w1.segments.length).toBeGreaterThan(0);
    await submit(id, s2.attempt, 1, [proposal(6, 8)]);
    expect((await finish(id, s2.attempt)).body.data.status).toBe('completed');
    expect(await status(c)).toMatchObject({ status: 'READY' });
    expect((await reservation(c))[0]!.status).toBe('SETTLED');
    expect(((await highlightsOf(c)).body.data as HighlightsDto).highlights).toHaveLength(2); // both windows' answers counted
  });
});

describe('reviewing candidates', () => {
  async function member(c: Ctx, role: WorkspaceRole) {
    const m = await TestClient.register(app, { name: role });
    await models().WorkspaceMember.create({ workspaceId: c.owner.workspaceId, userId: m.user.id, role });
    m.session = { ...m.session!, workspaces: [{ ...m.session!.workspaces[0]!, id: c.owner.workspaceId }] };
    return m;
  }
  async function ready(): Promise<Ctx & { ids: string[] }> {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [proposal(0, 2), proposal(3, 5, { scores: scores(9) })]);
    await submit(id, s.attempt, 1);
    await finish(id, s.attempt);
    const list = ((await highlightsOf(c)).body.data as HighlightsDto).highlights;
    return { ...c, ids: list.map((h) => h.id) };
  }
  const patch = (c: Ctx, who: TestClient, hid: string, status: unknown, ws = c.owner.workspaceId) => who.patch(`/workspaces/${ws}/videos/${c.videoId}/highlights/${hid}`, { status });

  it('is 404 until detection has run', async () => {
    const c = await uploaded();
    expect((await highlightsOf(c)).status).toBe(404);
  });

  it('lets an editor select and dismiss, and counts the selection', async () => {
    const c = await ready();
    const res = await patch(c, c.owner, c.ids[0]!, 'SELECTED');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: c.ids[0], status: 'SELECTED' });
    expect((await patch(c, c.owner, c.ids[1]!, 'DISMISSED')).body.data.status).toBe('DISMISSED');
    expect((await status(c)).highlights).toMatchObject({ selectedCount: 1, candidateCount: 2 });
    expect((await patch(c, c.owner, c.ids[0]!, 'SUGGESTED')).body.data.status).toBe('SUGGESTED'); // undo
  });

  it('validates the status and the id', async () => {
    const c = await ready();
    expect((await patch(c, c.owner, c.ids[0]!, 'DELETED')).status).toBe(422);
    expect((await patch(c, c.owner, 'not-a-uuid', 'SELECTED')).status).toBe(422);
    expect((await patch(c, c.owner, '00000000-0000-4000-8000-000000000000', 'SELECTED')).status).toBe(404);
  });

  it('lets viewers read but not change, and hides everything from other workspaces', async () => {
    const c = await ready();
    const viewer = await member(c, 'VIEWER');
    expect((await highlightsOf(c, viewer)).status).toBe(200);
    expect((await patch(c, viewer, c.ids[0]!, 'SELECTED')).status).toBe(403);
    const editor = await member(c, 'EDITOR');
    expect((await patch(c, editor, c.ids[0]!, 'SELECTED')).status).toBe(200);

    const stranger = await TestClient.register(app);
    expect((await highlightsOf(c, stranger)).status).toBe(404); // not a member of that workspace: indistinguishable from absent
    // Their own workspace, someone else's video: not found.
    expect((await stranger.get(`/workspaces/${stranger.workspaceId}/videos/${c.videoId}/highlights`)).status).toBe(404);
    expect((await patch(c, stranger, c.ids[0]!, 'SELECTED', stranger.workspaceId)).status).toBe(404);
    expect((await request(app).get(`/api/v1/workspaces/${c.owner.workspaceId}/videos/${c.videoId}/highlights`)).status).toBe(401);
    const [row] = await sql<{ status: string }>(`SELECT status FROM highlight_candidates WHERE id = :id`, { id: c.ids[0] });
    expect(row!.status).toBe('SELECTED'); // still the editor's choice, untouched by the stranger
  });
});

describe('cleanup', () => {
  it('deleting the video removes its windows, results and candidates', async () => {
    const c = await uploaded();
    const id = await toHighlights(c);
    const s = await start(id);
    await submit(id, s.attempt, 0, [proposal(0, 2)]);
    await submit(id, s.attempt, 1);
    await finish(id, s.attempt);
    expect((await c.owner.delete(wsPath(c.owner, `/videos/${c.videoId}`))).status).toBe(204);
    for (const t of ['highlight_windows', 'highlight_results', 'highlight_candidates']) {
      expect(await sql(`SELECT 1 FROM ${t} WHERE source_video_id = :id`, { id: c.videoId })).toHaveLength(0);
    }
  });
});
