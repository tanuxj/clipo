import request from 'supertest';
import { QueryTypes } from 'sequelize';
import { getEnv } from '../../../config/env';
import { getSequelize } from '../../../database/sequelize';
import {
  buildTestApp,
  closeDb,
  cookieValue,
  STRONG_PASSWORD,
  TestClient,
  uniqueEmail,
} from '../../../../test/helpers';
import { TokenService } from '../tokens';

const app = buildTestApp();
const tokens = new TokenService(getEnv());

afterAll(closeDb);

describe('registration', () => {
  it('creates the user, a personal workspace owned by them, and HttpOnly session cookies', async () => {
    const email = uniqueEmail();
    const res = await request(app).post('/api/v1/auth/register').send({
      name: 'Ada Lovelace',
      email: email.toUpperCase(),
      password: STRONG_PASSWORD,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.user).toMatchObject({ email, name: 'Ada Lovelace', emailVerified: false });
    expect(res.body.data.workspaces).toHaveLength(1);
    expect(res.body.data.workspaces[0]).toMatchObject({ role: 'OWNER', name: "Ada Lovelace's workspace" });

    // Secrets never appear in the body.
    expect(JSON.stringify(res.body)).not.toMatch(/password|hash|token/i);

    const cookies = ([] as string[]).concat(res.headers['set-cookie'] as unknown as string[]);
    const access = cookies.find((c) => c.startsWith('clipo_at='))!;
    const refresh = cookies.find((c) => c.startsWith('clipo_rt='))!;
    const csrf = cookies.find((c) => c.startsWith('clipo_csrf='))!;
    expect(access).toMatch(/HttpOnly/i);
    expect(access).toMatch(/SameSite=Lax/i);
    expect(refresh).toMatch(/HttpOnly/i);
    expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
    expect(csrf).not.toMatch(/HttpOnly/i); // must be readable by the SPA
  });

  it('rejects a duplicate email regardless of case', async () => {
    const email = uniqueEmail();
    await TestClient.register(app, { email });
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Other', email: email.toUpperCase(), password: STRONG_PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('validates input', async () => {
    const weak = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'A', email: uniqueEmail(), password: 'short' });
    expect(weak.status).toBe(422);
    expect(weak.body.error.details[0]).toMatchObject({ in: 'body', path: 'password' });

    const badEmail = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'A', email: 'nope', password: STRONG_PASSWORD });
    expect(badEmail.status).toBe(422);
  });

  it('stores an Argon2id hash, never the password', async () => {
    const client = await TestClient.register(app);
    const [row] = await getSequelize().query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = :id',
      { replacements: { id: client.user.id }, type: QueryTypes.SELECT },
    );
    expect(row!.password_hash).toMatch(/^\$argon2id\$/);
    expect(row!.password_hash).not.toContain(STRONG_PASSWORD);
  });
});

describe('login', () => {
  it('signs in with correct credentials and /me returns the user', async () => {
    const email = uniqueEmail();
    await TestClient.register(app, { email });

    const client = new TestClient(app);
    const res = await client.post('/auth/login', { email, password: STRONG_PASSWORD });
    expect(res.status).toBe(200);

    const me = await client.get('/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe(email);
    expect(me.body.data.workspaces).toHaveLength(1);
  });

  it('gives the same generic error for a wrong password and an unknown email', async () => {
    const email = uniqueEmail();
    await TestClient.register(app, { email });

    const wrongPw = await request(app).post('/api/v1/auth/login').send({ email, password: 'wrong-password-123' });
    const unknown = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: uniqueEmail(), password: 'wrong-password-123' });

    expect(wrongPw.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrongPw.body.error.message).toBe(unknown.body.error.message);
  });

  it('refuses disabled accounts and ends their existing sessions', async () => {
    const email = uniqueEmail();
    const client = await TestClient.register(app, { email });
    expect((await client.get('/auth/me')).status).toBe(200);

    await getSequelize().query("UPDATE users SET status = 'DISABLED' WHERE email = :email", {
      replacements: { email },
    });

    expect((await client.get('/auth/me')).status).toBe(401);
    const login = await request(app).post('/api/v1/auth/login').send({ email, password: STRONG_PASSWORD });
    expect(login.status).toBe(401);
  });
});

describe('authentication', () => {
  it('rejects requests without a session or with a forged token', async () => {
    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
    const forged = await request(app).get('/api/v1/auth/me').set('Cookie', 'clipo_at=not.a.jwt');
    expect(forged.status).toBe(401);
  });

  it('rejects a validly-signed token whose session does not exist', async () => {
    const client = await TestClient.register(app);
    const token = await tokens.signAccessToken({
      userId: client.user.id,
      sessionId: '00000000-0000-4000-8000-000000000000',
    });
    const res = await request(app).get('/api/v1/auth/me').set('Cookie', `clipo_at=${token}`);
    expect(res.status).toBe(401);
  });
});

describe('CSRF protection', () => {
  it('blocks cookie-authenticated state changes without the CSRF header', async () => {
    const client = await TestClient.register(app);
    client.csrf = undefined; // simulate a cross-site request that cannot read the cookie

    const res = await client.post('/auth/logout');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_INVALID');
  });

  it('blocks a mismatched CSRF header', async () => {
    const client = await TestClient.register(app);
    client.csrf = 'forged-value';
    const res = await client.post('/auth/logout');
    expect(res.status).toBe(403);
  });
});

describe('logout', () => {
  it('revokes the session server-side even though the access JWT has not expired', async () => {
    const client = await TestClient.register(app);
    const accessToken = client.accessToken!;
    expect((await request(app).get('/api/v1/auth/me').set('Cookie', `clipo_at=${accessToken}`)).status).toBe(200);

    expect((await client.post('/auth/logout')).status).toBe(204);

    // Replaying the still-unexpired JWT must fail: the session behind it is revoked.
    const replay = await request(app).get('/api/v1/auth/me').set('Cookie', `clipo_at=${accessToken}`);
    expect(replay.status).toBe(401);
  });

  it('also invalidates the refresh token', async () => {
    const client = await TestClient.register(app);
    const refreshToken = client.refreshToken!;
    await client.post('/auth/logout');

    const csrf = 'w'.repeat(24);
    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [`clipo_rt=${refreshToken}`, `clipo_csrf=${csrf}`])
      .set('X-CSRF-Token', csrf);
    expect(res.status).toBe(401);
  });

  it('is idempotent without a session', async () => {
    const res = await request(app).post('/api/v1/auth/logout');
    expect(res.status).toBe(204);
  });
});

describe('refresh token rotation', () => {
  const hash = (t: string) => tokens.hashRefreshToken(t);

  it('issues a new refresh token each time and keeps the session alive', async () => {
    const client = await TestClient.register(app);
    const first = client.refreshToken!;

    const res = await client.post('/auth/refresh');
    expect(res.status).toBe(200);
    expect(client.refreshToken).not.toBe(first);
    expect((await client.get('/auth/me')).status).toBe(200);
  });

  it('rejects an immediately replayed token without killing the new session (multi-tab race)', async () => {
    const client = await TestClient.register(app);
    const old = client.refreshToken!;
    await client.post('/auth/refresh');

    const csrf = 'x'.repeat(24);
    const replay = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [`clipo_rt=${old}`, `clipo_csrf=${csrf}`])
      .set('X-CSRF-Token', csrf);
    expect(replay.status).toBe(401);

    expect((await client.get('/auth/me')).status).toBe(200); // legitimate session survives
  });

  it('treats a replay outside the grace window as theft and revokes the whole token family', async () => {
    const client = await TestClient.register(app);
    const stolen = client.refreshToken!;
    await client.post('/auth/refresh'); // legitimate rotation; `stolen` is now revoked
    expect((await client.get('/auth/me')).status).toBe(200);

    await getSequelize().query(
      "UPDATE sessions SET revoked_at = now() - interval '1 minute' WHERE refresh_token_hash = :h",
      { replacements: { h: hash(stolen) } },
    );

    const csrf = 'y'.repeat(24);
    const replay = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [`clipo_rt=${stolen}`, `clipo_csrf=${csrf}`])
      .set('X-CSRF-Token', csrf);
    expect(replay.status).toBe(401);
    expect(cookieValue(replay, 'clipo_rt')).toBe(''); // cookies cleared on rejection

    // The attacker's replay burned the family: the victim's current session is dead too.
    expect((await client.get('/auth/me')).status).toBe(401);
    expect((await client.post('/auth/refresh')).status).toBe(401);
  });

  it('rejects a missing or unknown refresh token', async () => {
    expect((await request(app).post('/api/v1/auth/refresh')).status).toBe(401);
    const csrf = 'z'.repeat(24);
    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [`clipo_rt=${'a'.repeat(43)}`, `clipo_csrf=${csrf}`])
      .set('X-CSRF-Token', csrf);
    expect(res.status).toBe(401);
  });
});
