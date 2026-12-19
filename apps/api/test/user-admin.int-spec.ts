import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdmin } from '../src/cli/create-admin.js';
import { UserAdminService } from '../src/users/user-admin.service.js';
import {
  createTestApp,
  DEFAULT_PASSWORD,
  loginUser,
  prismaOf,
  registerUser,
  resetState,
} from './helpers.js';

let app: INestApplication;
let svc: UserAdminService;
beforeAll(async () => {
  ({ app } = await createTestApp());
  svc = app.get(UserAdminService);
});
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('REQ-006 账户停用', () => {
  it('disabling revokes sessions (401), blocks login (403) and writes an audit log', async () => {
    const victim = await registerUser(app, 'victim@example.com');
    const { id: adminId } = await createAdmin(prismaOf(app), {
      email: 'admin@example.com',
      password: DEFAULT_PASSWORD,
    });

    await svc.disableUser(victim.userId, adminId, '违规');
    expect((await victim.agent.get('/api/v1/users/me')).status).toBe(401);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'victim@example.com', password: DEFAULT_PASSWORD });
    expect(login.status).toBe(403);

    const audit = await prismaOf(app).auditLog.findFirstOrThrow({
      where: { action: 'user.disable' },
    });
    expect(audit).toMatchObject({
      actorId: adminId,
      resourceType: 'user',
      resourceId: victim.userId,
    });
    expect(audit.metadata).toEqual({ reason: '违规', revokedSessions: 1 });

    await svc.enableUser(victim.userId, adminId);
    await loginUser(app, 'victim@example.com');
    expect(await prismaOf(app).auditLog.count({ where: { action: 'user.enable' } })).toBe(1);
  });

  it('cannot disable yourself', async () => {
    const { id } = await createAdmin(prismaOf(app), {
      email: 'self@example.com',
      password: DEFAULT_PASSWORD,
    });
    await expect(svc.disableUser(id, id, 'x')).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('cannot disable the last active admin', async () => {
    const { id: a } = await createAdmin(prismaOf(app), {
      email: 'a@example.com',
      password: DEFAULT_PASSWORD,
    });
    const { id: b } = await createAdmin(prismaOf(app), {
      email: 'b@example.com',
      password: DEFAULT_PASSWORD,
    });
    await svc.disableUser(b, a, 'rotate');
    // b 已停用后，a 是最后一个 ACTIVE 管理员；由普通用户（如 13 的系统操作）发起也不允许
    const user = await registerUser(app, 'c@example.com');
    await expect(svc.disableUser(a, user.userId, 'x')).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('returns NOT_FOUND for an unknown user', async () => {
    const user = await registerUser(app, 'd@example.com');
    await expect(
      svc.disableUser('00000000-0000-4000-8000-000000000000', user.userId, 'x'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
