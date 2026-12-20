import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AdminExistsError, createAdmin } from '../src/cli/create-admin.js';
import {
  createTestApp,
  DEFAULT_PASSWORD,
  loginUser,
  prismaOf,
  registerUser,
  resetState,
} from './helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('REQ-005.01 角色守卫与管理员创建', () => {
  it('returns 403 FORBIDDEN for a regular user on an ADMIN endpoint', async () => {
    const user = await registerUser(app, 'user@example.com');
    const res = await user.agent.get('/api/v1/dev/admin-only');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('returns 401 when not logged in', async () => {
    expect((await request(app.getHttpServer()).get('/api/v1/dev/admin-only')).status).toBe(401);
  });

  it('allows an admin created by the CLI', async () => {
    const result = await createAdmin(prismaOf(app), {
      email: 'Root@Example.com',
      password: DEFAULT_PASSWORD,
    });
    expect(result.created).toBe(true);
    const admin = await loginUser(app, 'root@example.com');
    const res = await admin.agent.get('/api/v1/dev/admin-only');
    expect(res.status).toBe(200);
    // 02 REQ-001：管理员不自动具备开发者身份（开发者需申请，见 06）
    expect((await admin.agent.get('/api/v1/users/me')).body.roles).toEqual(['USER', 'ADMIN']);
    expect(await prismaOf(app).auditLog.count({ where: { action: 'user.create_admin' } })).toBe(1);
  });

  it('refuses to promote an existing (possibly squatted) account by default', async () => {
    const squatter = await registerUser(app, 'promote@example.com');
    await expect(
      createAdmin(prismaOf(app), { email: 'promote@example.com', password: 'AdminPass1' }),
    ).rejects.toBeInstanceOf(AdminExistsError);
    expect((await squatter.agent.get('/api/v1/users/me')).body.roles).toEqual(['USER']);
  });

  it('with --promote-existing resets the password and revokes existing sessions', async () => {
    const squatter = await registerUser(app, 'promote2@example.com');
    // 提权前签发的重置令牌（CR：提权后必须作废）
    await prismaOf(app).passwordResetToken.create({
      data: {
        userId: squatter.userId,
        tokenHash: 'pre-promotion',
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const result = await createAdmin(prismaOf(app), {
      email: 'promote2@example.com',
      password: 'AdminPass1',
      promoteExisting: true,
    });
    expect(result).toEqual({ id: squatter.userId, created: false });
    expect((await squatter.agent.get('/api/v1/users/me')).status).toBe(401);
    expect(
      (
        await request(app.getHttpServer())
          .post('/api/v1/auth/login')
          .send({ email: 'promote2@example.com', password: DEFAULT_PASSWORD })
      ).status,
    ).toBe(401);
    const tokens = await prismaOf(app).passwordResetToken.findMany({
      where: { userId: squatter.userId },
    });
    expect(tokens.every((t) => t.usedAt !== null)).toBe(true);
    const admin = await loginUser(app, 'promote2@example.com', 'AdminPass1');
    expect((await admin.agent.get('/api/v1/dev/admin-only')).status).toBe(200);
  });

  it('cannot obtain ADMIN through registration', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: 'sneaky@example.com', password: DEFAULT_PASSWORD, roles: ['ADMIN'] });
    expect(res.status).toBe(201);
    expect(res.body.roles).toEqual(['USER']);
  });
});

describe('06 REQ-001.01 多角色', () => {
  it('同一用户可同时为 DEVELOPER 与 REVIEWER，任一角色满足即放行', async () => {
    const u = await registerUser(app, 'multi@example.com');
    await prismaOf(app).user.update({
      where: { id: u.userId },
      data: { roles: ['USER', 'DEVELOPER', 'REVIEWER'] },
    });
    const c = await loginUser(app, 'multi@example.com');
    expect((await c.agent.get('/api/v1/users/me')).body.roles).toEqual([
      'USER',
      'DEVELOPER',
      'REVIEWER',
    ]);
    // REVIEWER 可进入审核接口，但没有 ADMIN 仍不能访问管理员接口
    expect((await c.agent.get('/api/v1/admin/developer-applications')).status).toBe(200);
    expect((await c.agent.get('/api/v1/dev/admin-only')).status).toBe(403);
  });
});
