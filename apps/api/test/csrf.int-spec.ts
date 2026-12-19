import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '@agent-studio/contracts';
import { createTestApp, registerUser, resetState } from './helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('REQ-002.04 CSRF', () => {
  it('rejects a logged-in write without the header with 403 CSRF_INVALID', async () => {
    const client = await registerUser(app, 'a@example.com');
    const res = await client.agent.patch('/api/v1/users/me').send({ nickname: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CSRF_INVALID');
  });

  it('rejects a mismatched header with 403', async () => {
    const client = await registerUser(app, 'b@example.com');
    const res = await client.agent
      .patch('/api/v1/users/me')
      .set(CSRF_HEADER, 'not-the-token')
      .send({ nickname: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CSRF_INVALID');
  });

  it('accepts a matching header', async () => {
    const client = await registerUser(app, 'c@example.com');
    const res = await client.patch('/api/v1/users/me').send({ nickname: '新昵称' });
    expect(res.status).toBe(200);
    expect(res.body.nickname).toBe('新昵称');
  });

  it('does not require the header for safe methods', async () => {
    const client = await registerUser(app, 'd@example.com');
    expect((await client.agent.get('/api/v1/users/me')).status).toBe(200);
  });

  it('applies to logout once logged in, so a forged logout cannot end the session', async () => {
    const client = await registerUser(app, 'e@example.com');
    expect((await client.agent.post('/api/v1/auth/logout')).status).toBe(403);
    expect((await client.agent.get('/api/v1/users/me')).status).toBe(200);
  });

  it('exempts login and register', async () => {
    const client = await registerUser(app, 'f@example.com');
    // 已登录状态下再次登录不需要 CSRF 头
    const res = await client.agent
      .post('/api/v1/auth/login')
      .send({ email: 'f@example.com', password: 'Passw0rd123' });
    expect(res.status).toBe(200);
  });
});
