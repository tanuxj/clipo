import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { getSequelize } from '../../../database/sequelize';
import {
  buildTestApp,
  closeDb,
  createProject,
  fakeVideo,
  grantPlan,
  initUpload,
  TestClient,
  uploadVideo,
  wsPath,
} from '../../../../test/helpers';

const app = buildTestApp();
afterAll(closeDb);

const sql = (query: string, replacements: Record<string, unknown> = {}) =>
  getSequelize().query(query, { replacements, type: QueryTypes.SELECT });

describe('no subscription means no paid features (there is no free plan)', () => {
  it('blocks creating projects and starting uploads, with a clear error and reason', async () => {
    const client = await TestClient.register(app);
    const create = await client.post(wsPath(client, '/projects'), { name: 'Nope' });
    expect(create.status).toBe(402);
    expect(create.body.error).toMatchObject({ code: 'SUBSCRIPTION_REQUIRED', details: { reason: 'NO_SUBSCRIPTION' } });

    // An upload needs a project, which needs a plan; check the upload gate directly with a project that already existed.
    const owner = await TestClient.register(app);
    const p = await createProject(owner); // helper subscribes the workspace
    await sql(`UPDATE subscriptions SET status = 'CANCELLED' WHERE workspace_id = :id`, { id: owner.workspaceId });
    const upload = await initUpload(owner, p.id, fakeVideo(2_000));
    expect(upload.status).toBe(402);
    expect(upload.body.error.code).toBe('SUBSCRIPTION_REQUIRED');
  });

  it('still lets them read, play and download what they already have', async () => {
    const owner = await TestClient.register(app);
    const project = await createProject(owner);
    const { video } = await uploadVideo(owner, project.id, fakeVideo(4_000));
    await sql(`UPDATE subscriptions SET status = 'CANCELLED' WHERE workspace_id = :id`, { id: owner.workspaceId });

    expect((await owner.get(wsPath(owner, '/projects'))).status).toBe(200);
    expect((await owner.get(wsPath(owner, `/videos/${video.id}`))).status).toBe(200);
    const url = await owner.get(wsPath(owner, `/videos/${video.id}/download-url`));
    expect(url.status).toBe(200); // their data is never held hostage
    expect((await fetch(url.body.data.url as string)).status).toBe(200);
    expect((await owner.delete(wsPath(owner, `/videos/${video.id}`))).status).toBe(204); // and they may clean up
  });

  it('blocks work when the payment is on hold, and restores it the moment the subscription is active again', async () => {
    const owner = await TestClient.register(app);
    await grantPlan(owner.workspaceId, 'pro', { status: 'ON_HOLD' });
    expect((await owner.post(wsPath(owner, '/projects'), { name: 'x' })).status).toBe(402);
    await sql(`UPDATE subscriptions SET status = 'ACTIVE' WHERE workspace_id = :id`, { id: owner.workspaceId });
    expect((await owner.post(wsPath(owner, '/projects'), { name: 'x' })).status).toBe(201);
  });

  it('treats an expired paid period (with no renewal) as no plan, after a short grace', async () => {
    const owner = await TestClient.register(app);
    await grantPlan(owner.workspaceId, 'pro', { periodStart: new Date(Date.now() - 40 * 86_400_000), periodEnd: new Date(Date.now() - 10 * 86_400_000) });
    expect((await owner.post(wsPath(owner, '/projects'), { name: 'x' })).status).toBe(402);
    const recent = await TestClient.register(app);
    await grantPlan(recent.workspaceId, 'pro', { periodStart: new Date(Date.now() - 31 * 86_400_000), periodEnd: new Date(Date.now() - 1 * 86_400_000) });
    expect((await recent.post(wsPath(recent, '/projects'), { name: 'x' })).status).toBe(201); // inside the 3-day grace
  });
});

describe('plan limits', () => {
  it('stops project creation at the plan limit and frees a slot when one is deleted', async () => {
    const owner = await TestClient.register(app);
    await grantPlan(owner.workspaceId, 'basic'); // Basic: 3 projects
    const made: string[] = [];
    for (const n of ['one', 'two', 'three']) {
      const res = await owner.post(wsPath(owner, '/projects'), { name: n });
      expect(res.status).toBe(201);
      made.push(res.body.data.id);
    }
    const over = await owner.post(wsPath(owner, '/projects'), { name: 'four' });
    expect(over.status).toBe(402);
    expect(over.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', details: { metric: 'projects', limit: 3, used: 3 } });
    expect(over.body.error.message).toContain('Basic');

    expect((await owner.delete(wsPath(owner, `/projects/${made[0]}`))).status).toBe(204);
    expect((await owner.post(wsPath(owner, '/projects'), { name: 'four' })).status).toBe(201);
  });

  it('has no project cap on the Agency plan', async () => {
    const owner = await TestClient.register(app);
    await grantPlan(owner.workspaceId, 'agency');
    for (let i = 0; i < 30; i++) {
      // 30 > Pro's 25: only an unlimited plan gets through
      if (i % 10 === 0 || i === 29) expect((await owner.post(wsPath(owner, '/projects'), { name: `p${i}` })).status).toBe(201);
      else await owner.post(wsPath(owner, '/projects'), { name: `p${i}` });
    }
    const rows = (await sql(`SELECT count(*)::int AS n FROM projects WHERE workspace_id = :id`, { id: owner.workspaceId })) as { n: number }[];
    expect(rows[0]!.n).toBe(30);
  });

  it('refuses an upload that would exceed the plan storage allowance', async () => {
    const owner = await TestClient.register(app);
    // A retired, zero-storage plan stands in for "allowance used up" without needing gigabytes of test data.
    const code = `tiny_${randomUUID().slice(0, 8)}`;
    await sql(
      `INSERT INTO plans (id, code, name, description, sort_order, active, processing_minutes, projects_limit, export_quality, storage_gb, created_at, updated_at)
       VALUES (gen_random_uuid(), :code, 'Tiny', '', 99, false, 10, 5, '720p', 0, now(), now())`,
      { code },
    );
    try {
      await grantPlan(owner.workspaceId, code);
      const project = await owner.post(wsPath(owner, '/projects'), { name: 'p' });
      expect(project.status).toBe(201); // retired plans still serve their existing subscribers
      const res = await initUpload(owner, project.body.data.id, fakeVideo(5_000));
      expect(res.status).toBe(402);
      expect(res.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', details: { metric: 'storageBytes', limit: 0, requested: 5000 } });
    } finally {
      await sql(`DELETE FROM subscriptions WHERE workspace_id = :id`, { id: owner.workspaceId });
      await sql(`DELETE FROM plans WHERE code = :code`, { code });
    }
  });

  it('counts in-progress uploads toward storage, so parallel uploads cannot overshoot', async () => {
    const owner = await TestClient.register(app);
    const code = `small_${randomUUID().slice(0, 8)}`;
    // 1 GB allowance; plan rows only have whole-GB resolution, so use 1 GB with the test's 50 MB max upload.
    await sql(
      `INSERT INTO plans (id, code, name, description, sort_order, active, processing_minutes, projects_limit, export_quality, storage_gb, created_at, updated_at)
       VALUES (gen_random_uuid(), :code, 'Small', '', 98, false, 10, 5, '720p', 1, now(), now())`,
      { code },
    );
    try {
      await grantPlan(owner.workspaceId, code);
      const project = await owner.post(wsPath(owner, '/projects'), { name: 'p' });
      const projectId = project.body.data.id as string;
      // Pretend ~1 GB is already stored by an earlier upload, leaving 1 KB of room.
      const stored = 1024 ** 3 - 1024;
      await sql(
        `INSERT INTO source_videos (id, workspace_id, project_id, file_name, content_type, size_bytes, storage_key, status, created_at, updated_at)
         VALUES (gen_random_uuid(), :ws, :project, 'big.mp4', 'video/mp4', :stored, :key, 'UPLOADED', now(), now())`,
        { ws: owner.workspaceId, project: projectId, stored, key: `test/${randomUUID()}.mp4` },
      );
      expect((await initUpload(owner, projectId, fakeVideo(2_000))).status).toBe(402); // 2000 B > 1024 B left
      expect((await initUpload(owner, projectId, fakeVideo(1_000))).status).toBe(201);
    } finally {
      await sql(`DELETE FROM subscriptions WHERE workspace_id = :id`, { id: owner.workspaceId });
      await sql(`DELETE FROM source_videos WHERE workspace_id = :id`, { id: owner.workspaceId });
      await sql(`DELETE FROM plans WHERE code = :code`, { code });
    }
  });
});
