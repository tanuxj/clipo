import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import type { AuthSessionDto } from '@clipo/shared-types';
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
