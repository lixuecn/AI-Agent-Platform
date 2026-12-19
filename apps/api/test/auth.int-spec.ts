import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE } from '@agent-studio/contracts';
import { hashToken } from '../src/auth/session.service.js';
import { UserAdminService } from '../src/users/user-admin.service.js';
import {
  cookieValue,
  createTestApp,
  DEFAULT_PASSWORD,
  loginUser,
  prismaOf,
  registerUser,
  resetState,
} from './helpers.js';

let app: INestApplication;
const http = () => request(app.getHttpServer());

beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('REQ-001 注册', () => {
  it('creates a user with an argon2id hash, logs in and returns 201 with a summary', async () => {
    const res = await http()
      .post('/api/v1/auth/register')
      .send({ email: 'Alice@Example.com', password: DEFAULT_PASSWORD });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      email: 'alice@example.com',
      nickname: 'alice',
      roles: ['USER', 'DEVELOPER'],
      status: 'ACTIVE',
    });
    expect(res.body).not.toHaveProperty('passwordHash');

    const user = await prismaOf(app).user.findUniqueOrThrow({
      where: { email: 'alice@example.com' },
    });
    expect(user.passwordHash).not.toBe(DEFAULT_PASSWORD);
    expect(user.passwordHash.startsWith('$argon2id$')).toBe(true);

    const cookies = res.headers['set-cookie'] as unknown as string[];
    const sid = cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
    expect(sid).toMatch(/HttpOnly/i);
    expect(sid).toMatch(/SameSite=Lax/i);
    const csrf = cookies.find((c) => c.startsWith('csrf_token='))!;
    expect(csrf).not.toMatch(/HttpOnly/i);
  });

  it('rejects a duplicate email regardless of case with 409 EMAIL_TAKEN', async () => {
    await registerUser(app, 'bob@example.com');
    const res = await http()
      .post('/api/v1/auth/register')
      .send({ email: 'BOB@example.com', password: DEFAULT_PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EMAIL_TAKEN');
  });

  it.each([
    [{ email: 'not-an-email', password: DEFAULT_PASSWORD }, 'email'],
    [{ email: 'c@example.com', password: 'short1' }, 'password'],
    [{ email: 'c@example.com', password: 'lettersonly' }, 'password'],
    [{ email: 'c@example.com', password: '1234567890' }, 'password'],
    [{ email: 'c@example.com', password: DEFAULT_PASSWORD, nickname: 'x'.repeat(33) }, 'nickname'],
  ])('rejects invalid input %j with 400', async (body, field) => {
    const res = await http().post('/api/v1/auth/register').send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.details.map((d: { path: string }) => d.path)).toContain(field);
  });

  it('limits registrations to 10 per IP per hour', async () => {
    for (let i = 0; i < 10; i++) await registerUser(app, `u${i}@example.com`);
    const res = await http()
      .post('/api/v1/auth/register')
      .send({ email: 'u10@example.com', password: DEFAULT_PASSWORD });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('RATE_LIMITED');
  });
});

describe('REQ-002 登录与退出', () => {
  it('logs in with correct credentials and sets cookies', async () => {
    await registerUser(app, 'dave@example.com');
    const client = await loginUser(app, 'DAVE@example.com');
    expect(client.sid).toBeTruthy();
    expect(client.csrf).toBeTruthy();
    const me = await client.agent.get('/api/v1/users/me');
    expect(me.status).toBe(200);
    expect(me.body.email).toBe('dave@example.com');
  });

  it('returns the same 401 for a wrong password and an unknown email', async () => {
    await registerUser(app, 'erin@example.com');
    const wrong = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'erin@example.com', password: 'Wrong12345' });
    const unknown = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'Wrong12345' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect({ ...wrong.body, requestId: '' }).toEqual({ ...unknown.body, requestId: '' });
  });

  it('returns 403 ACCOUNT_DISABLED for a disabled account', async () => {
    const victim = await registerUser(app, 'frank@example.com');
    const admin = await registerUser(app, 'admin@example.com');
    await app.get(UserAdminService).disableUser(victim.userId, admin.userId, 'test');
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'frank@example.com', password: DEFAULT_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ACCOUNT_DISABLED');
  });

  it('returns 429 on the 6th attempt after 5 failures, even with the right password', async () => {
    await registerUser(app, 'gina@example.com');
    for (let i = 0; i < 5; i++) {
      const res = await http()
        .post('/api/v1/auth/login')
        .send({ email: 'gina@example.com', password: 'Wrong12345' });
      expect(res.status).toBe(401);
    }
    const sixth = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'gina@example.com', password: DEFAULT_PASSWORD });
    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe('RATE_LIMITED');
  });

  it('clears the email failure counter after a successful login', async () => {
    await registerUser(app, 'hank@example.com');
    for (let i = 0; i < 3; i++)
      await http()
        .post('/api/v1/auth/login')
        .send({ email: 'hank@example.com', password: 'Wrong12345' });
    await loginUser(app, 'hank@example.com');
    const keys = await app
      .get((await import('../src/infra/redis.service.js')).RedisService)
      .client.keys('rl:login:email:*');
    expect(keys).toHaveLength(0);
  });

  it('logout revokes the session: the old sid then gets 401', async () => {
    const client = await registerUser(app, 'ivy@example.com');
    const out = await client.post('/api/v1/auth/logout');
    expect(out.status).toBe(204);
    expect(cookieValue(out.headers['set-cookie'] as unknown as string[], SESSION_COOKIE)).toBe('');
    const me = await http()
      .get('/api/v1/users/me')
      .set('Cookie', `${SESSION_COOKIE}=${client.sid}`);
    expect(me.status).toBe(401);
    expect(me.body.code).toBe('UNAUTHENTICATED');
  });

  it('logout without a session returns 204', async () => {
    expect((await http().post('/api/v1/auth/logout')).status).toBe(204);
  });

  it('rejects unauthenticated access to protected endpoints with 401', async () => {
    const res = await http().get('/api/v1/users/me');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('rejects an expired session', async () => {
    const client = await registerUser(app, 'jack@example.com');
    await prismaOf(app).session.update({
      where: { tokenHash: hashToken(client.sid) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await client.agent.get('/api/v1/users/me')).status).toBe(401);
  });

  it('renews a session with less than one day left and re-sets the cookie', async () => {
    const client = await registerUser(app, 'kate@example.com');
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    await prismaOf(app).session.update({
      where: { tokenHash: hashToken(client.sid) },
      data: { expiresAt: soon },
    });
    const res = await client.agent.get('/api/v1/users/me');
    expect(res.status).toBe(200);
    expect(cookieValue(res.headers['set-cookie'] as unknown as string[], SESSION_COOKIE)).toBe(
      client.sid,
    );
    const session = await prismaOf(app).session.findUniqueOrThrow({
      where: { tokenHash: hashToken(client.sid) },
    });
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
  });

  it('stores only the sha256 of the session token', async () => {
    const client = await registerUser(app, 'leo@example.com');
    const sessions = await prismaOf(app).session.findMany();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.tokenHash).toBe(hashToken(client.sid));
    expect(sessions[0]!.tokenHash).not.toBe(client.sid);
  });
});
