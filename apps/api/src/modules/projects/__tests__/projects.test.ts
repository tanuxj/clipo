import type { WorkspaceRole } from '@clipo/shared-types';
import { getEnv } from '../../../config/env';
import { S3StorageProvider } from '../../../integrations/storage/s3.storage';
import {
  buildTestApp,
  closeDb,
  createProject,
  fakeVideo,
  models,
  grantPlan,
  TestClient,
  uploadVideo,
  wsPath,
} from '../../../../test/helpers';

const app = buildTestApp();
const storage = new S3StorageProvider(getEnv());
afterAll(closeDb);

async function addMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<void> {
  await models().WorkspaceMember.create({ workspaceId, userId, role });
}

async function team(roles: WorkspaceRole[]) {
  const owner = await TestClient.register(app, { name: 'Owner' });
  const members: TestClient[] = [];
  for (const role of roles) {
    const c = await TestClient.register(app, { name: role });
    await addMember(owner.workspaceId, c.user.id, role);
    // Members act inside the owner's workspace.
    c.session = { ...c.session!, workspaces: [{ ...c.session!.workspaces[0]!, id: owner.workspaceId }] };
    members.push(c);
  }
  return { owner, members };
}

describe('project CRUD', () => {
  it('creates, reads, updates and lists a project', async () => {
    const a = await TestClient.register(app);
    await grantPlan(a.workspaceId);
    const created = await a.post(wsPath(a, '/projects'), { name: '  Podcast ep 12  ', description: 'Raw interview' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      name: 'Podcast ep 12', // trimmed
      description: 'Raw interview',
      videoCount: 0,
      workspaceId: a.workspaceId,
    });
    const id = created.body.data.id as string;

    expect((await a.get(wsPath(a, `/projects/${id}`))).body.data.name).toBe('Podcast ep 12');

    const renamed = await a.patch(wsPath(a, `/projects/${id}`), { name: 'Ep 12 final' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: 'Ep 12 final', description: 'Raw interview' });

    const cleared = await a.patch(wsPath(a, `/projects/${id}`), { description: '' });
    expect(cleared.body.data.description).toBeNull();

    const list = await a.get(wsPath(a, '/projects'));
    expect(list.body.data.items.map((p: { id: string }) => p.id)).toContain(id);
    expect(list.body.data).toMatchObject({ page: 1, pageSize: 20 });
  });

  it('validates input', async () => {
    const a = await TestClient.register(app);
    expect((await a.post(wsPath(a, '/projects'), { name: '   ' })).status).toBe(422);
    expect((await a.post(wsPath(a, '/projects'), { name: 'x'.repeat(121) })).status).toBe(422);
    const p = await createProject(a);
    expect((await a.patch(wsPath(a, `/projects/${p.id}`), {})).status).toBe(422);
    expect((await a.get(wsPath(a, '/projects?pageSize=1000'))).status).toBe(422);
    expect((await a.get(wsPath(a, '/projects/not-a-uuid'))).status).toBe(422);
  });

  it('paginates and searches, treating % and _ literally', async () => {
    const a = await TestClient.register(app);
    for (const name of ['Alpha', 'Beta', 'Gamma', '100% real', 'a_b']) await createProject(a, name);

    const page1 = await a.get(wsPath(a, '/projects?pageSize=2&page=1'));
    const page3 = await a.get(wsPath(a, '/projects?pageSize=2&page=3'));
    expect(page1.body.data.items).toHaveLength(2);
    expect(page1.body.data.total).toBe(5);
    expect(page3.body.data.items).toHaveLength(1);

    const names = async (q: string) =>
      (await a.get(wsPath(a, `/projects?q=${encodeURIComponent(q)}`))).body.data.items.map((p: { name: string }) => p.name);
    expect(await names('alp')).toEqual(['Alpha']);
    expect(await names('%')).toEqual(['100% real']); // not "match everything"
    expect(await names('_')).toEqual(['a_b']);
  });

  it('counts only fully uploaded videos', async () => {
    const a = await TestClient.register(app);
    const p = await createProject(a);
    expect((await a.get(wsPath(a, `/projects/${p.id}`))).body.data.videoCount).toBe(0);
    await uploadVideo(a, p.id, fakeVideo(2048));
    expect((await a.get(wsPath(a, `/projects/${p.id}`))).body.data.videoCount).toBe(1);
  });

  it('deletes the project and every stored object under it', async () => {
    const a = await TestClient.register(app);
    const p = await createProject(a);
    const { video } = await uploadVideo(a, p.id, fakeVideo(4096));
    const prefix = `workspaces/${a.workspaceId}/projects/${p.id}/`;
    expect(await storage.listObjects(prefix)).toHaveLength(1);

    expect((await a.delete(wsPath(a, `/projects/${p.id}`))).status).toBe(204);

    expect(await storage.listObjects(prefix)).toEqual([]);
    expect((await a.get(wsPath(a, `/projects/${p.id}`))).status).toBe(404);
    expect((await a.get(wsPath(a, `/videos/${video.id}`))).status).toBe(404); // rows cascaded
  });
});

describe('roles', () => {
  it('viewer reads only; editor creates and edits; only admin+ deletes', async () => {
    const { owner, members } = await team(['VIEWER', 'EDITOR', 'ADMIN']);
    const [viewer, editor, admin] = members as [TestClient, TestClient, TestClient];
    const p = await createProject(owner);

    expect((await viewer.get(wsPath(viewer, '/projects'))).status).toBe(200);
    expect((await viewer.get(wsPath(viewer, `/projects/${p.id}`))).status).toBe(200);
    expect((await viewer.post(wsPath(viewer, '/projects'), { name: 'No' })).status).toBe(403);
    expect((await viewer.patch(wsPath(viewer, `/projects/${p.id}`), { name: 'No' })).status).toBe(403);

    expect((await editor.post(wsPath(editor, '/projects'), { name: 'Yes' })).status).toBe(201);
    expect((await editor.patch(wsPath(editor, `/projects/${p.id}`), { name: 'Renamed' })).status).toBe(200);
    expect((await editor.delete(wsPath(editor, `/projects/${p.id}`))).status).toBe(403);

    expect((await admin.delete(wsPath(admin, `/projects/${p.id}`))).status).toBe(204);
  });
});

describe('tenant isolation', () => {
  it('hides projects from other workspaces on every route', async () => {
    const a = await TestClient.register(app);
    const b = await TestClient.register(app);
    const p = await createProject(a, 'A secret');

    // B uses A's workspace id: not a member, so the whole workspace is invisible.
    for (const res of [
      await b.get(`/workspaces/${a.workspaceId}/projects`),
      await b.get(`/workspaces/${a.workspaceId}/projects/${p.id}`),
      await b.post(`/workspaces/${a.workspaceId}/projects`, { name: 'Injected' }),
      await b.patch(`/workspaces/${a.workspaceId}/projects/${p.id}`, { name: 'Hijacked' }),
      await b.delete(`/workspaces/${a.workspaceId}/projects/${p.id}`),
    ]) {
      expect(res.status).toBe(404);
    }

    // B uses their own workspace id with A's project id: the project is not theirs.
    for (const res of [
      await b.get(wsPath(b, `/projects/${p.id}`)),
      await b.patch(wsPath(b, `/projects/${p.id}`), { name: 'Hijacked' }),
      await b.delete(wsPath(b, `/projects/${p.id}`)),
    ]) {
      expect(res.status).toBe(404);
    }

    expect((await b.get(wsPath(b, '/projects'))).body.data.items).toEqual([]);
    const intact = await a.get(wsPath(a, `/projects/${p.id}`));
    expect(intact.body.data.name).toBe('A secret');
  });

  it('requires authentication', async () => {
    const a = await TestClient.register(app);
    const anon = new TestClient(app);
    expect((await anon.get(wsPath(a, '/projects'))).status).toBe(401);
  });
});
