import request from 'supertest';
import { createApp } from '../../../app';
import { parseEnv } from '../../../config/env';
import { HealthService, type DependencyCheck } from '../health.service';

const env = parseEnv(process.env);

const build = (checks: DependencyCheck[]) => createApp(env, { health: new HealthService(checks) });
const ok = (name: string): DependencyCheck => ({ name, check: async () => undefined });
const fail = (name: string): DependencyCheck => ({
  name,
  check: async () => {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432 secret-host');
  },
});

describe('health endpoints', () => {
  it('GET /health/live returns 200 without touching dependencies', async () => {
    const res = await request(build([fail('postgres')])).get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('GET /health/ready returns 200 when all dependencies are healthy', async () => {
    const res = await request(build([ok('postgres'), ok('redis')])).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.checks.postgres.status).toBe('ok');
  });

  it('GET /health/ready returns 503 and does not leak error details when one fails', async () => {
    const res = await request(build([ok('redis'), fail('postgres')])).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.postgres).toMatchObject({ status: 'fail', error: 'unavailable' });
    expect(JSON.stringify(res.body)).not.toContain('secret-host');
  });

  it('reports a timeout for a hung dependency', async () => {
    const hung: DependencyCheck = { name: 'rabbitmq', timeoutMs: 20, check: () => new Promise(() => undefined) };
    const res = await request(build([hung])).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks.rabbitmq.error).toBe('timeout');
  });
});
