import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import type { AuthSessionDto, SourceVideoDto, UploadSessionDto, UploadUrlsDto } from '@clipo/shared-types';
import { createApp } from '../src/app';
import { buildServices } from '../src/container';
import { getEnv } from '../src/config/env';
import { initModels } from '../src/database/models';
import { closeSequelize, getSequelize } from '../src/database/sequelize';
import { HealthService } from '../src/modules/health/health.service';

export function buildTestApp(): Express {
  const env = getEnv();
  const sequelize = getSequelize();
  const services = buildServices(env, sequelize, initModels(sequelize));
  return createApp(env, { health: new HealthService([]), services });
}

export const models = () => initModels(getSequelize());
export const closeDb = () => closeSequelize();

export const uniqueEmail = () => `user-${randomUUID()}@example.test`;
export const STRONG_PASSWORD = 'correct horse battery staple';

/** Extracts a cookie's value from a response's Set-Cookie headers. */
export function cookieValue(res: request.Response, name: string): string | undefined {
  const raw = ([] as string[]).concat((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []);
  const line = raw.find((c) => c.startsWith(`${name}=`));
  return line ? decodeURIComponent(line.split(';')[0]!.slice(name.length + 1)) : undefined;
}

type Method = 'get' | 'post' | 'patch' | 'delete';

/**
 * A browser-like client: keeps cookies and echoes the CSRF cookie back in the
 * X-CSRF-Token header on every request, like the real web app does.
 */
export class TestClient {
  readonly agent: ReturnType<typeof request.agent>;
  csrf: string | undefined;
  session?: AuthSessionDto;
  /** Raw refresh token from the most recent auth response. */
  refreshToken: string | undefined;
  /** Raw access JWT from the most recent auth response. */
  accessToken: string | undefined;

  constructor(app: Express) {
    this.agent = request.agent(app);
  }

  async call(method: Method, path: string, body?: object): Promise<request.Response> {
    let req = this.agent[method](`/api/v1${path}`);
    if (this.csrf) req = req.set('X-CSRF-Token', this.csrf);
    const res = await (body ? req.send(body) : req);
    const csrf = cookieValue(res, 'clipo_csrf');
    if (csrf) this.csrf = csrf;
    const access = cookieValue(res, 'clipo_at');
    if (access) this.accessToken = access;
    const refresh = cookieValue(res, 'clipo_rt');
    if (refresh) this.refreshToken = refresh;
    return res;
  }

  get = (p: string) => this.call('get', p);
  post = (p: string, b?: object) => this.call('post', p, b);
  patch = (p: string, b?: object) => this.call('patch', p, b);
  delete = (p: string) => this.call('delete', p);

  static async register(
    app: Express,
    overrides: Partial<{ name: string; email: string; password: string }> = {},
  ): Promise<TestClient> {
    const client = new TestClient(app);
    const res = await client.post('/auth/register', {
      name: 'Test User',
      email: uniqueEmail(),
      password: STRONG_PASSWORD,
      ...overrides,
    });
    if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
    client.session = res.body.data;
    return client;
  }

  get user() {
    return this.session!.user;
  }
  get workspaceId() {
    return this.session!.workspaces[0]!.id;
  }
}

// ---- media + upload helpers ---------------------------------------------------

/** A buffer that passes the MP4 ("ftyp") signature check. Pass ext 'mkv' for an EBML header. */
export function fakeVideo(size: number, ext: 'mp4' | 'mkv' = 'mp4'): Buffer {
  const buf = Buffer.alloc(size, 7);
  if (ext === 'mp4') {
    buf.writeUInt32BE(24, 0);
    buf.write('ftypisom', 4, 'latin1');
  } else {
    buf.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  }
  return buf;
}

export const MiB = 1024 * 1024;

export const put = (url: string, body: Buffer, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'PUT', body: new Uint8Array(body), headers });

export const wsPath = (client: TestClient, rest: string) => `/workspaces/${client.workspaceId}${rest}`;

export async function createProject(client: TestClient, name = 'Test project'): Promise<{ id: string }> {
  const res = await client.post(wsPath(client, '/projects'), { name });
  if (res.status !== 201) throw new Error(`createProject failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}

export async function initUpload(
  client: TestClient,
  projectId: string,
  buffer: Buffer,
  fileName = 'clip.mp4',
  extra: object = {},
) {
  return client.post(wsPath(client, '/uploads'), { projectId, fileName, sizeBytes: buffer.length, ...extra });
}

/** Sends every part (or the single object) exactly like the browser would, but does NOT complete. */
export async function sendBytes(client: TestClient, session: UploadSessionDto, buffer: Buffer): Promise<void> {
  if (session.mode === 'SINGLE') {
    const res = await client.post(wsPath(client, `/uploads/${session.uploadId}/urls`), {});
    const urls = res.body.data as UploadUrlsDto;
    const sent = await put(urls.uploadUrl!, buffer, urls.headers);
    if (sent.status !== 200) throw new Error(`single PUT failed: ${sent.status}`);
    return;
  }
  const numbers = Array.from({ length: session.partCount! }, (_, i) => i + 1);
  const res = await client.post(wsPath(client, `/uploads/${session.uploadId}/urls`), { partNumbers: numbers });
  for (const part of (res.body.data as UploadUrlsDto).parts!.reverse()) {
    const start = (part.partNumber - 1) * session.partSize!;
    const sent = await put(part.url, buffer.subarray(start, Math.min(start + session.partSize!, buffer.length)));
    if (sent.status !== 200) throw new Error(`part ${part.partNumber} PUT failed: ${sent.status}`);
  }
}

/** Full happy path: init, send bytes, complete. */
export async function uploadVideo(
  client: TestClient,
  projectId: string,
  buffer: Buffer,
  fileName = 'clip.mp4',
): Promise<{ session: UploadSessionDto; video: SourceVideoDto }> {
  const init = await initUpload(client, projectId, buffer, fileName);
  if (init.status !== 201) throw new Error(`init failed: ${init.status} ${JSON.stringify(init.body)}`);
  const session = init.body.data as UploadSessionDto;
  await sendBytes(client, session, buffer);
  const done = await client.post(wsPath(client, `/uploads/${session.uploadId}/complete`));
  if (done.status !== 200) throw new Error(`complete failed: ${done.status} ${JSON.stringify(done.body)}`);
  return { session, video: done.body.data };
}
