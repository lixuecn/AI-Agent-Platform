import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE } from '@agent-studio/contracts';
import { AuthService } from '../src/auth/auth.service.js';
import { PasswordService } from '../src/auth/password.service.js';
import { SessionService } from '../src/auth/session.service.js';
import { createTestApp, DEFAULT_PASSWORD, prismaOf, registerUser, resetState } from './helpers.js';

let app: INestApplication;
const http = () => request(app.getHttpServer());
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('02 CR 加固', () => {
  it('concurrent wrong logins cannot exceed 5 verifications per window', async () => {
    await registerUser(app, 'burst@example.com');
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        http()
          .post('/api/v1/auth/login')
          .send({ email: 'burst@example.com', password: 'Wrong12345' }),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
  });

  it('does not issue a session when the password hash changed after verification', async () => {
    const client = await registerUser(app, 'race@example.com');
    const user = await prismaOf(app).user.findUniqueOrThrow({ where: { id: client.userId } });
    const sessions = app.get(SessionService);
    // 模拟：校验通过时读到的是旧哈希，随后密码被重置
    await prismaOf(app).user.update({
      where: { id: user.id },
      data: { passwordHash: '$argon2id$changed' },
    });
    expect(await sessions.create(user.id, {}, user.passwordHash)).toBeNull();
    // 账户停用同理
    await prismaOf(app).user.update({
      where: { id: user.id },
      data: { passwordHash: user.passwordHash, status: 'DISABLED' },
    });
    expect(await sessions.create(user.id, {}, user.passwordHash)).toBeNull();
  });

  it('ignores spoofed X-Forwarded-For when no proxy is trusted', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await http()
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', `10.0.0.${i}`)
        .send({ email: `xff${i}@example.com`, password: DEFAULT_PASSWORD });
      expect(res.status).toBe(201);
    }
    const blocked = await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', '10.0.0.99')
      .send({ email: 'xff99@example.com', password: DEFAULT_PASSWORD });
    expect(blocked.status).toBe(429);
  });

  it('health ignores session cookies entirely', async () => {
    const res = await http().get('/api/v1/health').set('Cookie', `${SESSION_COOKIE}=garbage-token`);
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('头像存储故障返回 503', () => {
  let brokenApp: INestApplication;
  beforeAll(async () => {
    // 存储根目录指向一个普通文件：写入必然失败（模拟磁盘/权限故障）
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'broken-storage-')), 'not-a-dir');
    writeFileSync(file, 'x');
    ({ app: brokenApp } = await createTestApp({ STORAGE_LOCAL_DIR: file }));
  });
  afterAll(() => brokenApp.close());

  it('upload failure is STORAGE_UNAVAILABLE, not a generic 500', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    );
    const client = await registerUser(brokenApp, 'storage@example.com');
    const res = await client
      .post('/api/v1/users/me/avatar')
      .attach('file', png, { filename: 'a.png', contentType: 'image/png' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('STORAGE_UNAVAILABLE');
  });

  it('03 CR：修改密码期间密码被并发重置时不覆盖新密码', async () => {
    const c = await registerUser(app, 'race@example.com');
    const passwords = app.get(PasswordService);
    const realHash = passwords.hash.bind(passwords);
    const spy = vi.spyOn(passwords, 'hash').mockImplementationOnce(async (pw: string) => {
      // 哈希期间另一个请求（如重置密码）已提交新密码
      await prismaOf(app).user.update({
        where: { id: c.userId },
        data: { passwordHash: await realHash('ResetBy0ther') },
      });
      return realHash(pw);
    });
    try {
      const res = await c
        .put('/api/v1/users/me/password')
        .send({ currentPassword: DEFAULT_PASSWORD, newPassword: 'Mine12345' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_CURRENT_PASSWORD');
    } finally {
      spy.mockRestore();
    }
    const ok = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'race@example.com', password: 'ResetBy0ther' });
    expect(ok.status).toBe(200);
  });

  it('03 CR：申请重置密码不等待查库与发信即返回', async () => {
    await registerUser(app, 'slow@example.com');
    const auth = app.get(AuthService);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(auth, 'forgotPassword').mockImplementationOnce(() => gate);
    try {
      const res = await http()
        .post('/api/v1/auth/password/forgot')
        .send({ email: 'slow@example.com' });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ accepted: true });
    } finally {
      release();
      await auth.drainBackground();
      spy.mockRestore();
    }
  });
});
