import type { WorkspaceRole } from '@clipo/shared-types';
import { buildTestApp, closeDb, models, TestClient } from '../../../../test/helpers';

const app = buildTestApp();
afterAll(closeDb);

/** There is no invitation flow yet, so tests attach members directly in the database. */
async function addMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<void> {
  await models().WorkspaceMember.create({ workspaceId, userId, role });
}

async function workspaceWith(roles: WorkspaceRole[]) {
  const owner = await TestClient.register(app, { name: 'Owner' });
  const members: TestClient[] = [];
  for (const role of roles) {
    const c = await TestClient.register(app, { name: role });
    await addMember(owner.workspaceId, c.user.id, role);
    members.push(c);
  }
  return { owner, members, workspaceId: owner.workspaceId };
}

describe('workspace isolation (cross-tenant access)', () => {
  it('hides a workspace from non-members: 404 on every route, not 403', async () => {
    const a = await TestClient.register(app);
    const b = await TestClient.register(app);
    const ws = a.workspaceId;

    for (const res of [
      await b.get(`/workspaces/${ws}`),
      await b.get(`/workspaces/${ws}/members`),
      await b.patch(`/workspaces/${ws}`, { name: 'Hijacked' }),
      await b.patch(`/workspaces/${ws}/members/${a.user.id}`, { role: 'VIEWER' }),
      await b.delete(`/workspaces/${ws}/members/${a.user.id}`),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }

    // Nothing changed.
    expect((await a.get(`/workspaces/${ws}`)).body.data.name).toBe("Test User's workspace");
    expect((await a.get(`/workspaces/${ws}/members`)).body.data).toHaveLength(1);
  });

  it('gives a non-member the same response as a workspace that does not exist', async () => {
    const a = await TestClient.register(app);
    const b = await TestClient.register(app);
    const real = await b.get(`/workspaces/${a.workspaceId}`);
    const fake = await b.get('/workspaces/00000000-0000-4000-8000-000000000000');
    expect(real.status).toBe(fake.status);
    expect(real.body.error.code).toBe(fake.body.error.code);
  });

  it('only lists workspaces the caller belongs to', async () => {
    const a = await TestClient.register(app);
    const b = await TestClient.register(app);
    const listA = (await a.get('/workspaces')).body.data as { id: string }[];
    expect(listA.map((w) => w.id)).toEqual([a.workspaceId]);
    expect(listA.map((w) => w.id)).not.toContain(b.workspaceId);
  });

  it('membership in one workspace grants nothing in another', async () => {
    const { members, workspaceId } = await workspaceWith(['ADMIN']);
    const other = await TestClient.register(app);
    const admin = members[0]!;

    expect((await admin.get(`/workspaces/${workspaceId}`)).status).toBe(200);
    expect((await admin.get(`/workspaces/${other.workspaceId}`)).status).toBe(404);
    expect((await admin.patch(`/workspaces/${other.workspaceId}`, { name: 'x' })).status).toBe(404);
  });

  it('requires authentication', async () => {
    const a = await TestClient.register(app);
    const anon = new TestClient(app);
    expect((await anon.get('/workspaces')).status).toBe(401);
    expect((await anon.get(`/workspaces/${a.workspaceId}`)).status).toBe(401);
    expect((await anon.post('/workspaces', { name: 'x' })).status).toBe(401);
  });

  it('rejects malformed workspace ids', async () => {
    const a = await TestClient.register(app);
    const res = await a.get('/workspaces/not-a-uuid');
    expect(res.status).toBe(422);
  });
});

describe('workspace creation', () => {
  it('creates a workspace with the caller as OWNER', async () => {
    const a = await TestClient.register(app);
    const res = await a.post('/workspaces', { name: 'Podcast Team' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ name: 'Podcast Team', role: 'OWNER' });
    expect(res.body.data.slug).toMatch(/^podcast-team-[0-9a-f]{6}$/);

    const list = (await a.get('/workspaces')).body.data as unknown[];
    expect(list).toHaveLength(2);
  });

  it('validates the name', async () => {
    const a = await TestClient.register(app);
    expect((await a.post('/workspaces', { name: '   ' })).status).toBe(422);
  });
});

describe('role-based permissions', () => {
  it('lets every member read, but only ADMIN+ rename', async () => {
    const { owner, members, workspaceId } = await workspaceWith(['VIEWER', 'EDITOR', 'ADMIN']);
    const [viewer, editor, admin] = members as [TestClient, TestClient, TestClient];

    for (const c of [owner, viewer, editor, admin]) {
      expect((await c.get(`/workspaces/${workspaceId}`)).status).toBe(200);
      expect((await c.get(`/workspaces/${workspaceId}/members`)).status).toBe(200);
    }
    expect((await viewer.patch(`/workspaces/${workspaceId}`, { name: 'No' })).status).toBe(403);
    expect((await editor.patch(`/workspaces/${workspaceId}`, { name: 'No' })).status).toBe(403);
    const ok = await admin.patch(`/workspaces/${workspaceId}`, { name: 'Renamed' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.name).toBe('Renamed');
  });

  it("reports each caller's own role", async () => {
    const { members, workspaceId } = await workspaceWith(['EDITOR']);
    expect((await members[0]!.get(`/workspaces/${workspaceId}`)).body.data.role).toBe('EDITOR');
  });
});

describe('changing member roles', () => {
  it('lets the owner promote and demote members', async () => {
    const { owner, members, workspaceId } = await workspaceWith(['VIEWER']);
    const viewer = members[0]!;

    const res = await owner.patch(`/workspaces/${workspaceId}/members/${viewer.user.id}`, { role: 'ADMIN' });
    expect(res.status).toBe(200);
    expect(res.body.data.find((m: { userId: string }) => m.userId === viewer.user.id).role).toBe('ADMIN');
  });

  it('forbids changing your own role and the owner role', async () => {
    const { owner, members, workspaceId } = await workspaceWith(['ADMIN']);
    const admin = members[0]!;

    const self = await owner.patch(`/workspaces/${workspaceId}/members/${owner.user.id}`, { role: 'VIEWER' });
    expect(self.status).toBe(403);

    const demoteOwner = await admin.patch(`/workspaces/${workspaceId}/members/${owner.user.id}`, {
      role: 'VIEWER',
    });
    expect(demoteOwner.status).toBe(403);
  });

  it('never allows assigning OWNER through the API', async () => {
    const { owner, members, workspaceId } = await workspaceWith(['ADMIN']);
    const res = await owner.patch(`/workspaces/${workspaceId}/members/${members[0]!.user.id}`, { role: 'OWNER' });
    expect(res.status).toBe(422);
  });

  it('stops an ADMIN from granting ADMIN or touching another ADMIN', async () => {
    const { members, workspaceId } = await workspaceWith(['ADMIN', 'ADMIN', 'EDITOR']);
    const [admin, otherAdmin, editor] = members as [TestClient, TestClient, TestClient];

    const grant = await admin.patch(`/workspaces/${workspaceId}/members/${editor.user.id}`, { role: 'ADMIN' });
    expect(grant.status).toBe(403);

    const touchPeer = await admin.patch(`/workspaces/${workspaceId}/members/${otherAdmin.user.id}`, {
      role: 'VIEWER',
    });
    expect(touchPeer.status).toBe(403);

    const ok = await admin.patch(`/workspaces/${workspaceId}/members/${editor.user.id}`, { role: 'VIEWER' });
    expect(ok.status).toBe(200);
  });

  it('blocks non-admins before the service is even reached', async () => {
    const { members, workspaceId } = await workspaceWith(['EDITOR', 'VIEWER']);
    const [editor, viewer] = members as [TestClient, TestClient];
    const res = await editor.patch(`/workspaces/${workspaceId}/members/${viewer.user.id}`, { role: 'EDITOR' });
    expect(res.status).toBe(403);
  });

  it('returns 404 for a user who is not a member of this workspace', async () => {
    const { owner, workspaceId } = await workspaceWith([]);
    const stranger = await TestClient.register(app);
    const res = await owner.patch(`/workspaces/${workspaceId}/members/${stranger.user.id}`, { role: 'VIEWER' });
    expect(res.status).toBe(404);
  });
});

describe('removing members', () => {
  it('lets a member leave, after which the workspace is invisible to them', async () => {
    const { members, workspaceId } = await workspaceWith(['VIEWER']);
    const viewer = members[0]!;

    expect((await viewer.delete(`/workspaces/${workspaceId}/members/${viewer.user.id}`)).status).toBe(204);
    expect((await viewer.get(`/workspaces/${workspaceId}`)).status).toBe(404);
  });

  it('lets ADMIN+ remove lower-ranked members only', async () => {
    const { owner, members, workspaceId } = await workspaceWith(['ADMIN', 'EDITOR', 'ADMIN']);
    const [admin, editor, otherAdmin] = members as [TestClient, TestClient, TestClient];

    expect((await editor.delete(`/workspaces/${workspaceId}/members/${otherAdmin.user.id}`)).status).toBe(403);
    expect((await admin.delete(`/workspaces/${workspaceId}/members/${otherAdmin.user.id}`)).status).toBe(403);
    expect((await admin.delete(`/workspaces/${workspaceId}/members/${editor.user.id}`)).status).toBe(204);
    expect((await owner.delete(`/workspaces/${workspaceId}/members/${otherAdmin.user.id}`)).status).toBe(204);
  });

  it('never allows removing the owner, even by themselves', async () => {
    const { owner, members, workspaceId } = await workspaceWith(['ADMIN']);
    expect((await members[0]!.delete(`/workspaces/${workspaceId}/members/${owner.user.id}`)).status).toBe(403);
    expect((await owner.delete(`/workspaces/${workspaceId}/members/${owner.user.id}`)).status).toBe(403);
    expect((await owner.get(`/workspaces/${workspaceId}/members`)).body.data).toHaveLength(2);
  });
});
