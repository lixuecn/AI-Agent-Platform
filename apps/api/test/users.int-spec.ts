import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, prismaOf, registerUser, resetState } from './helpers.js';

// 1×1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

let app: INestApplication;
const http = () => request(app.getHttpServer());
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('REQ-004 个人中心', () => {
  it('GET /users/me returns only whitelisted fields', async () => {
    const client = await registerUser(app, 'a@example.com');
    const res = await client.agent.get('/api/v1/users/me');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      'availableCredits',
      'avatarUrl',
      'createdAt',
      'email',
      'id',
      'nickname',
      'roles',
      'status',
    ]);
    expect(res.body.avatarUrl).toBeNull();
  });

  it('PATCH /users/me updates the nickname with the registration rules', async () => {
    const client = await registerUser(app, 'b@example.com');
    expect(
      (await client.patch('/api/v1/users/me').send({ nickname: '  小王  ' })).body.nickname,
    ).toBe('小王');
    expect((await client.agent.get('/api/v1/users/me')).body.nickname).toBe('小王');
    const bad = await client.patch('/api/v1/users/me').send({ nickname: '' });
    expect(bad.status).toBe(400);
  });

  it('uploads a PNG avatar and serves it publicly', async () => {
    const client = await registerUser(app, 'c@example.com');
    const res = await client
      .post('/api/v1/users/me/avatar')
      .attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.avatarUrl).toMatch(new RegExp(`^/api/v1/users/${client.userId}/avatar\\?v=`));
    const img = await http().get(res.body.avatarUrl);
    expect(img.status).toBe(200);
    expect(img.headers['cache-control']).toBe('public, max-age=86400');
    expect(img.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(img.body as Buffer, PNG)).toBe(0);
  });

  it('公开缓存的头像响应不续期会话、不下发 Cookie（CR）', async () => {
    const client = await registerUser(app, 'cache@example.com');
    await client
      .post('/api/v1/users/me/avatar')
      .attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
    // 会话进入续期窗口
    await prismaOf(app).session.updateMany({
      data: { expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    });
    const img = await client.agent.get(`/api/v1/users/${client.userId}/avatar`);
    expect(img.status).toBe(200);
    expect(img.headers['set-cookie']).toBeUndefined();
  });

  it('rejects a text file disguised as PNG with 400 INVALID_FILE', async () => {
    const client = await registerUser(app, 'd@example.com');
    const res = await client
      .post('/api/v1/users/me/avatar')
      .attach('file', Buffer.from('just some text, not an image'), {
        filename: 'evil.png',
        contentType: 'image/png',
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_FILE');
  });

  it('rejects files larger than 2 MB with 400 INVALID_FILE', async () => {
    const client = await registerUser(app, 'e@example.com');
    const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
    const res = await client
      .post('/api/v1/users/me/avatar')
      .attach('file', big, { filename: 'big.png', contentType: 'image/png' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_FILE');
  });

  it('returns 404 for a user without an avatar', async () => {
    const client = await registerUser(app, 'f@example.com');
    expect((await http().get(`/api/v1/users/${client.userId}/avatar`)).status).toBe(404);
  });
});
