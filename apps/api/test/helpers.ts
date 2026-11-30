import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { QueryTypes } from 'sequelize';
import request from 'supertest';
import type { AuthSessionDto, SourceVideoDto, UploadSessionDto, UploadUrlsDto } from '@clipo/shared-types';
import { createApp } from '../src/app';
import { buildServices } from '../src/container';
import { getEnv } from '../src/config/env';
import { initModels } from '../src/database/models';
import { closeSequelize, getSequelize } from '../src/database/sequelize';
import { HealthService } from '../src/modules/health/health.service';

export function buildTestApp(envOverrides: Partial<ReturnType<typeof getEnv>> = {}): Express {
  const env = { ...getEnv(), ...envOverrides };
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

/** Test product ids for every plan price; the same values are written by `configureTestProducts`. */
export const TEST_PRODUCTS = {
  'basic:MONTH': 'prod_test_basic_month',
  'basic:YEAR': 'prod_test_basic_year',
  'pro:MONTH': 'prod_test_pro_month',
  'pro:YEAR': 'prod_test_pro_year',
  'agency:MONTH': 'prod_test_agency_month',
  'agency:YEAR': 'prod_test_agency_year',
} as const;

export async function configureTestProducts(): Promise<void> {
  const sequelize = getSequelize();
  for (const [key, productId] of Object.entries(TEST_PRODUCTS)) {
    const [code, interval] = key.split(':');
    await sequelize.query(
      `UPDATE plan_prices pp SET provider_product_id = :productId FROM plans p
        WHERE p.id = pp.plan_id AND p.code = :code AND pp.interval = :interval`,
      { replacements: { productId, code, interval } },
    );
  }
}

/**
 * Gives a workspace an active subscription by writing the row directly, standing in for the webhook that
 * would normally do it. Tests of the webhook path itself use real signed events instead.
 */
export async function grantPlan(
  workspaceId: string,
  planCode: string = 'pro',
  overrides: { status?: string; periodStart?: Date; periodEnd?: Date } = {},
): Promise<string> {
  const start = overrides.periodStart ?? new Date(Date.now() - 86_400_000);
  const end = overrides.periodEnd ?? new Date(Date.now() + 29 * 86_400_000);
  const providerId = `sub_test_${randomUUID()}`;
  await getSequelize().query(
    `INSERT INTO subscriptions (id, workspace_id, plan_id, interval, status, provider, provider_subscription_id,
                                current_period_start, current_period_end, last_event_at, created_at, updated_at)
     SELECT gen_random_uuid(), :workspaceId, id, 'MONTH', :status, 'dodo', :providerId, :start, :end, now(), now(), now()
       FROM plans WHERE code = :planCode`,
    { replacements: { workspaceId, planCode, status: overrides.status ?? 'ACTIVE', providerId, start, end } },
  );
  return providerId;
}

async function ensureSubscribed(workspaceId: string): Promise<void> {
  const [row] = await getSequelize().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM subscriptions WHERE workspace_id = :workspaceId AND status IN ('ACTIVE','PAST_DUE','ON_HOLD','PAUSED')`,
    { replacements: { workspaceId }, type: QueryTypes.SELECT },
  );
  if (!row || row.n === 0) await grantPlan(workspaceId, 'pro');
}

export async function createProject(client: TestClient, name = 'Test project'): Promise<{ id: string }> {
  await ensureSubscribed(client.workspaceId); // there is no free plan: project creation needs one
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
