import request from 'supertest';
import { z } from 'zod';
import express from 'express';
import { createApp } from '../../../app';
import { parseEnv, EnvValidationError } from '../../../config/env';
import { HealthService } from '../../../modules/health/health.service';
import { validate } from '../validate';
import { errorHandler } from '../error-handler';
import { requestId } from '../request-id';

const env = parseEnv(process.env);
const app = createApp(env, { health: new HealthService([]) });

describe('app basics', () => {
  it('serves the versioned API root with a request id header', async () => {
    const res = await request(app).get('/api/v1');
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('echoes a well-formed inbound request id and ignores a malformed one', async () => {
    const good = await request(app).get('/api/v1').set('X-Request-Id', 'abc12345-trace');
    expect(good.headers['x-request-id']).toBe('abc12345-trace');
    const bad = await request(app).get('/api/v1').set('X-Request-Id', 'bad id\twith spaces');
    expect(bad.headers['x-request-id']).not.toBe('bad id\twith spaces');
  });

  it('returns the standard error envelope for unknown routes', async () => {
    const res = await request(app).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND' });
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('returns 400 INVALID_JSON for malformed bodies', async () => {
    const res = await request(app)
      .post('/api/v1/anything')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('only reflects allow-listed CORS origins', async () => {
    const allowed = await request(app).get('/api/v1').set('Origin', 'http://localhost:3000');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    const denied = await request(app).get('/api/v1').set('Origin', 'https://evil.example');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows the CSRF header and credentials in cross-origin preflights (web app on another port)', async () => {
    const res = await request(app)
      .options('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'x-csrf-token,content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers']).toMatch(/x-csrf-token/i);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });
});

describe('validate middleware', () => {
  const testApp = express();
  testApp.use(requestId, express.json());
  testApp.post(
    '/x',
    validate({ body: z.object({ email: z.string().email(), age: z.number().int().min(18) }) }),
    (req, res) => {
      res.json({ data: req.validated.body });
    },
  );
  testApp.use(errorHandler);

  it('passes parsed data through', async () => {
    const res = await request(testApp).post('/x').send({ email: 'a@b.co', age: 20, extra: 1 });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ email: 'a@b.co', age: 20 });
  });

  it('returns 422 with per-field details', async () => {
    const res = await request(testApp).post('/x').send({ email: 'nope', age: 5 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toHaveLength(2);
  });
});

describe('env validation', () => {
  const prod = { ...process.env, NODE_ENV: 'production', APP_URL: 'https://app.example.com', CORS_ORIGINS: 'https://app.example.com', COOKIE_SECURE: 'true', ACCESS_TOKEN_SECRET: 'x'.repeat(48), PAYMENTS_MODE: 'live' };

  it('requires https for real storage hosts in production, but allows a private service name', () => {
    expect(() => parseEnv({ ...prod, R2_ENDPOINT: 'https://abc.r2.cloudflarestorage.com' })).not.toThrow();
    expect(() => parseEnv({ ...prod, R2_ENDPOINT: 'http://s3:9000' })).not.toThrow(); // docker network
    expect(() => parseEnv({ ...prod, R2_ENDPOINT: 'http://localhost:9000' })).not.toThrow();
    expect(() => parseEnv({ ...prod, R2_ENDPOINT: 'http://abc.r2.cloudflarestorage.com' })).toThrow(/R2_ENDPOINT/);
    expect(() => parseEnv({ ...prod, R2_ENDPOINT: 'http://s3:9000', R2_PUBLIC_ENDPOINT: 'http://files.example.com' })).toThrow(/R2_PUBLIC_ENDPOINT/);
  });

  it('never allows the fake payment provider in production, and requires a webhook secret with an API key', () => {
    expect(() => parseEnv({ ...prod, PAYMENTS_MODE: 'fake' })).toThrow(/PAYMENTS_MODE=fake is not allowed in production/);
    expect(() => parseEnv({ ...prod, DODO_API_KEY: 'sk_test_x', DODO_WEBHOOK_SECRET: '' })).toThrow(/DODO_WEBHOOK_SECRET/);
    expect(() => parseEnv({ ...prod, DODO_API_KEY: 'sk_test_x', DODO_WEBHOOK_SECRET: 'whsec_x' })).not.toThrow();
  });

  it('refuses placeholder secrets in production', () => {
    expect(() => parseEnv({ ...prod, ACCESS_TOKEN_SECRET: 'dev-only-access-token-secret-change-me-0123456789' })).toThrow(/ACCESS_TOKEN_SECRET/);
  });

  it('lists every problem at once', () => {
    try {
      parseEnv({ NODE_ENV: 'test', DATABASE_URL: 'not-a-url' });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(EnvValidationError);
      const msg = (err as Error).message;
      expect(msg).toContain('DATABASE_URL');
      expect(msg).toContain('REDIS_URL');
      expect(msg).toContain('RABBITMQ_URL');
      expect(msg).toContain('APP_URL');
    }
  });

  it('rejects wildcard CORS and non-https APP_URL in production', () => {
    expect(() =>
      parseEnv({ ...process.env, NODE_ENV: 'production', PAYMENTS_MODE: 'live', CORS_ORIGINS: '*', APP_URL: 'http://x.test' }),
    ).toThrow(/CORS_ORIGINS[\s\S]*APP_URL/);
  });
});
