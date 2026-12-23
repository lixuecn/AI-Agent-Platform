import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '@agent-studio/contracts';
import { UserAdminService } from '../src/users/user-admin.service.js';
import {
  type Client,
  createTestApp,
  loginUser,
  prismaOf,
  registerUser,
  resetState,
} from './helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(() => resetState(app));

const APPLY = {
  displayName: 'Acme Labs',
  bio: '我们做图片生成服务',
  serviceIntro: '提供文案、代码和图片生成三类 Agent 服务',
};

/** 直接改库授予角色后重新登录（会话缓存的是登录时读取的用户）。 */
async function userWithRoles(email: string, roles: Role[]): Promise<Client> {
  const c = await registerUser(app, email);
  await prismaOf(app).user.update({ where: { id: c.userId }, data: { roles } });
  return loginUser(app, email);
}

async function apply(c: Client, body: Record<string, unknown> = APPLY) {
  return c.post('/api/v1/developers/me').send({ expectedUserId: c.userId, ...body });
}

/** 注册 → 申请 → 管理员审核通过，返回带资料 ID 的客户端。 */
async function approvedDeveloper(
  email: string,
  displayName: string,
): Promise<Client & { profileId: string }> {
  const u = await registerUser(app, email);
  const { body } = await apply(u, { ...APPLY, displayName });
  const admin = await userWithRoles(`admin-${email}`, ['USER', 'ADMIN']);
  const res = await admin
    .post(`/api/v1/admin/developer-applications/${body.id}/review`)
    .send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 });
  expect(res.status).toBe(200);
  return Object.assign(u, { profileId: body.id as string });
}

describe('06 REQ-002 开发者申请与审核', () => {
  it('申请 → 审核通过 → 角色包含 DEVELOPER，并写审计', async () => {
    const user = await registerUser(app, 'dev@example.com');
    const me0 = await user.agent.get('/api/v1/developers/me');
    expect(me0.status).toBe(200);
    expect(me0.body).toMatchObject({
      userId: user.userId,
      profile: null,
      roles: ['USER'],
      canApply: true,
    });

    const res = await apply(user);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      displayName: 'Acme Labs',
      status: 'PENDING',
      contactEmail: 'dev@example.com', // 默认账号邮箱
    });
    expect((await user.agent.get('/api/v1/developers/me')).body.canApply).toBe(false);

    const reviewer = await userWithRoles('reviewer@example.com', ['USER', 'REVIEWER']);
    const list = await reviewer.agent.get('/api/v1/admin/developer-applications?status=PENDING');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);

    const ok = await reviewer
      .post(`/api/v1/admin/developer-applications/${res.body.id}/review`)
      .send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('APPROVED');

    const me = await user.agent.get('/api/v1/users/me');
    expect(me.body.roles).toEqual(['USER', 'DEVELOPER']);
    const actions = (
      await prismaOf(app).auditLog.findMany({
        where: { resourceType: 'developer_profile' },
        orderBy: { createdAt: 'asc' },
      })
    ).map((a) => [a.action, a.actorId]);
    expect(actions).toEqual([
      ['developer.apply', user.userId],
      ['developer.approve', reviewer.userId],
      ['admin.developer.review', reviewer.userId],
    ]);

    // 已审核的申请不能再次审核
    const again = await reviewer
      .post(`/api/v1/admin/developer-applications/${res.body.id}/review`)
      .send({ decision: 'REJECT', note: '再次审核意见', revision: 1 });
    expect(again.status).toBe(409);
  });

  it('驳回需要审核意见；驳回后可修改再次提交', async () => {
    const user = await registerUser(app, 'rej@example.com');
    const { body } = await apply(user);
    const admin = await userWithRoles('admin@example.com', ['USER', 'ADMIN']);
    const url = `/api/v1/admin/developer-applications/${body.id}/review`;

    const noNote = await admin.post(url).send({ decision: 'REJECT', revision: 1 });
    expect(noNote.status).toBe(400);
    expect(noNote.body.details[0].path).toBe('note');

    const rej = await admin
      .post(url)
      .send({ decision: 'REJECT', note: '服务说明不清楚', revision: 1 });
    expect(rej.body).toMatchObject({ status: 'REJECTED', reviewNote: '服务说明不清楚' });
    const me = (await user.agent.get('/api/v1/developers/me')).body;
    expect(me).toMatchObject({ canApply: true, roles: ['USER'] });

    const re = await apply(user, {
      ...APPLY,
      serviceIntro: '更详细的服务说明：提供三类能力',
      expectedRevision: 1,
    });
    expect(re.status).toBe(201);
    expect(re.body).toMatchObject({
      id: body.id,
      status: 'PENDING',
      reviewNote: null,
      revision: 2,
    });
    expect(await prismaOf(app).auditLog.count({ where: { action: 'developer.reapply' } })).toBe(1);
  });

  it('重复提交 409；显示名不区分大小写唯一 409；参数校验 400', async () => {
    const a = await registerUser(app, 'a@example.com');
    expect((await apply(a)).status).toBe(201);
    const dup = await apply(a);
    expect(dup.status).toBe(409);

    const b = await registerUser(app, 'b@example.com');
    const clash = await apply(b, { ...APPLY, displayName: 'ACME labs' });
    expect(clash.status).toBe(409);
    expect(clash.body.details[0].path).toBe('displayName');

    const bad = await apply(b, { displayName: 'x', serviceIntro: '短' });
    expect(bad.status).toBe(400);
    expect(bad.body.details.map((d: { path: string }) => d.path).sort()).toEqual([
      'displayName',
      'serviceIntro',
    ]);
    const badEmail = await apply(b, { ...APPLY, displayName: 'B Co', contactEmail: 'nope' });
    expect(badEmail.status).toBe(400);
  });

  it('携带其他用户的 expectedUserId 提交返回 409，不创建申请（防止切换账号后旧页面误提交）', async () => {
    const a = await registerUser(app, 'ea@example.com');
    const b = await registerUser(app, 'eb@example.com');
    const res = await apply(b, { ...APPLY, expectedUserId: a.userId });
    expect(res.status).toBe(409);
    expect(await prismaOf(app).developerProfile.count()).toBe(0);
    expect((await apply(b, { ...APPLY, expectedUserId: undefined })).status).toBe(400);
  });

  it('并发提交只成功一次', async () => {
    const a = await registerUser(app, 'race@example.com');
    const results = await Promise.all([apply(a), apply(a), apply(a)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await prismaOf(app).developerProfile.count()).toBe(1);
  });

  it('并发审核只有一个生效', async () => {
    const u = await registerUser(app, 'cr@example.com');
    const { body } = await apply(u);
    const r1 = await userWithRoles('r1@example.com', ['USER', 'REVIEWER']);
    const r2 = await userWithRoles('r2@example.com', ['USER', 'REVIEWER']);
    const url = `/api/v1/admin/developer-applications/${body.id}/review`;
    const out = await Promise.all([
      r1.post(url).send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 }),
      r2.post(url).send({ decision: 'REJECT', note: '资料不符合要求', revision: 1 }),
    ]);
    expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('普通用户与运维不能审核；不能审核自己的申请', async () => {
    const u = await registerUser(app, 'self@example.com');
    const { body } = await apply(u);
    const url = `/api/v1/admin/developer-applications/${body.id}/review`;
    expect(
      (await u.post(url).send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 })).status,
    ).toBe(403);
    const op = await userWithRoles('op@example.com', ['USER', 'OPERATOR']);
    expect(
      (await op.post(url).send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 })).status,
    ).toBe(403);
    expect((await op.agent.get('/api/v1/admin/developer-applications')).status).toBe(403);

    // 审核员自己申请开发者，不能自己审核
    const rv = await userWithRoles('rv@example.com', ['USER', 'REVIEWER']);
    const own = await apply(rv, { ...APPLY, displayName: 'Reviewer Co' });
    const selfReview = await rv
      .post(`/api/v1/admin/developer-applications/${own.body.id}/review`)
      .send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 });
    expect(selfReview.status).toBe(403);
  });

  it('停用用户不能提交（会话被撤销）', async () => {
    const u = await registerUser(app, 'off@example.com');
    const admin = await userWithRoles('adm@example.com', ['USER', 'ADMIN']);
    await app.get(UserAdminService).disableUser(u.userId, admin.userId, 'test');
    expect((await apply(u)).status).toBe(401);
  });

  it('管理员撤销开发者身份后移除 DEVELOPER 角色，不能再修改资料或重新申请', async () => {
    const u = await registerUser(app, 'rvk@example.com');
    const { body } = await apply(u);
    const admin = await userWithRoles('root@example.com', ['USER', 'ADMIN']);
    await admin
      .post(`/api/v1/admin/developer-applications/${body.id}/review`)
      .send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 });
    const reviewer = await userWithRoles('rv2@example.com', ['USER', 'REVIEWER']);
    expect(
      (
        await reviewer
          .post(`/api/v1/admin/developer-applications/${body.id}/revoke`)
          .send({ reason: '存在违规行为' })
      ).status,
    ).toBe(403);
    const r = await admin
      .post(`/api/v1/admin/developer-applications/${body.id}/revoke`)
      .send({ reason: '存在违规行为' });
    expect(r.body.status).toBe('REVOKED');
    expect((await u.agent.get('/api/v1/users/me')).body.roles).toEqual(['USER']);
    expect(
      (await u.patch('/api/v1/developers/me').send({ profileId: body.id, bio: 'x' })).status,
    ).toBe(403);
    expect((await apply(u)).status).toBe(409);
  });
});

describe('06 REQ-003 开发者资料', () => {
  it('修改后再次查询一致；显示名冲突 409', async () => {
    const a = await approvedDeveloper('pa@example.com', 'Alpha');
    await approvedDeveloper('pb@example.com', 'Beta');
    const res = await a.patch('/api/v1/developers/me').send({
      profileId: a.profileId,
      displayName: 'Alpha Studio',
      bio: '新简介',
      contactEmail: 'Biz@Example.com',
    });
    expect(res.status).toBe(200);
    const me = (await a.agent.get('/api/v1/developers/me')).body.profile;
    expect(me).toMatchObject({
      displayName: 'Alpha Studio',
      bio: '新简介',
      contactEmail: 'biz@example.com',
    });
    // 改成自己当前名字的大小写变体允许
    expect(
      (
        await a
          .patch('/api/v1/developers/me')
          .send({ profileId: a.profileId, displayName: 'ALPHA studio' })
      ).status,
    ).toBe(200);
    const clash = await a
      .patch('/api/v1/developers/me')
      .send({ profileId: a.profileId, displayName: 'beta' });
    expect(clash.status).toBe(409);
    // 改名同样按大小写折叠判重：Gross Labs 与 GROẞ LABS 冲突
    await approvedDeveloper('pg@example.com', 'Gross Labs');
    const sharp = await a
      .patch('/api/v1/developers/me')
      .send({ profileId: a.profileId, displayName: 'GROẞ LABS' });
    expect(sharp.status).toBe(409);
    expect((await a.patch('/api/v1/developers/me').send({ profileId: a.profileId })).status).toBe(
      400,
    );
    expect((await a.patch('/api/v1/developers/me').send({ bio: 'x' })).status).toBe(400);
  });

  it('非开发者修改资料 403（未申请或审核中）', async () => {
    const u = await registerUser(app, 'np@example.com');
    const fake = '00000000-0000-4000-8000-000000000000';
    expect(
      (await u.patch('/api/v1/developers/me').send({ profileId: fake, bio: 'x' })).status,
    ).toBe(403);
    const { body } = await apply(u);
    expect(
      (await u.patch('/api/v1/developers/me').send({ profileId: body.id, bio: 'x' })).status,
    ).toBe(403);
  });

  it('携带他人资料 ID 修改返回 409，对方资料不变（防止切换账号后旧页面误写）', async () => {
    const a = await approvedDeveloper('ta@example.com', 'Tab A');
    const b = await approvedDeveloper('tb@example.com', 'Tab B');
    const res = await b
      .patch('/api/v1/developers/me')
      .send({ profileId: a.profileId, displayName: 'Hijack', bio: 'A 的简介' });
    expect(res.status).toBe(409);
    const pa = await prismaOf(app).developerProfile.findUniqueOrThrow({
      where: { id: a.profileId },
    });
    const pb = await prismaOf(app).developerProfile.findUniqueOrThrow({
      where: { id: b.profileId },
    });
    expect([pa.displayName, pb.displayName, pb.bio]).toEqual(['Tab A', 'Tab B', APPLY.bio]);
  });

  it('撤销与修改并发：撤销先提交时修改必然失败，不写成功审计', async () => {
    const d = await approvedDeveloper('race-rv@example.com', 'Race Co');
    const prisma = prismaOf(app);
    let pending: Promise<{ status: number }> | undefined;
    await prisma.$transaction(async (tx) => {
      // 模拟撤销事务：锁住资料行并改为 REVOKED，提交前让 PATCH 开始执行
      await tx.$executeRaw`UPDATE developer_profiles SET status = 'REVOKED' WHERE id = ${d.profileId}::uuid`;
      pending = d
        .patch('/api/v1/developers/me')
        .send({ profileId: d.profileId, displayName: 'After Revoke' })
        .then((r) => r);
      await new Promise((r) => setTimeout(r, 300));
    });
    expect((await pending!).status).toBe(403);
    const row = await prisma.developerProfile.findUniqueOrThrow({ where: { id: d.profileId } });
    expect(row.displayName).toBe('Race Co');
    expect(await prisma.auditLog.count({ where: { action: 'developer.update' } })).toBe(0);
  });

  it('非 ASCII 显示名大小写不敏感唯一，且不会因数据库语言环境报 500', async () => {
    const a = await registerUser(app, 'u1@example.com');
    expect((await apply(a, { ...APPLY, displayName: 'Équipe Ünïcode' })).status).toBe(201);
    const b = await registerUser(app, 'u2@example.com');
    const clash = await apply(b, { ...APPLY, displayName: 'ÉQUIPE ÜNÏCODE' });
    expect(clash.status).toBe(409);
    // NFD 组合形式与 NFC 视为同名
    const nfd = await apply(b, { ...APPLY, displayName: 'équipe ünïcode'.normalize('NFD') });
    expect(nfd.status).toBe(409);
    expect((await apply(b, { ...APPLY, displayName: 'Straße Labs' })).status).toBe(201);
  });

  it('大小写折叠：希腊词尾 sigma 与 ß/SS 视为同名', async () => {
    const a = await registerUser(app, 'g1@example.com');
    expect((await apply(a, { ...APPLY, displayName: 'ΟΣ Labs' })).status).toBe(201);
    const b = await registerUser(app, 'g2@example.com');
    expect((await apply(b, { ...APPLY, displayName: 'οσ labs' })).status).toBe(409);
    expect((await apply(b, { ...APPLY, displayName: 'ος LABS' })).status).toBe(409);
    expect((await apply(b, { ...APPLY, displayName: 'Groß Co' })).status).toBe(201);
    const c = await registerUser(app, 'g3@example.com');
    expect((await apply(c, { ...APPLY, displayName: 'GROSS CO' })).status).toBe(409);
    // 大写 ẞ（U+1E9E）同样视为同名
    expect((await apply(c, { ...APPLY, displayName: 'GROẞ CO' })).status).toBe(409);
  });
});

describe('06 REQ-002 重新申请绑定申请版本', () => {
  it('连续两次驳回后，未刷新的旧表单（版本 1）提交返回 409，不覆盖版本 2', async () => {
    const u = await registerUser(app, 'twice@example.com');
    const { body } = await apply(u);
    const admin = await userWithRoles('tw-admin@example.com', ['USER', 'ADMIN']);
    const url = `/api/v1/admin/developer-applications/${body.id}/review`;
    await admin.post(url).send({ decision: 'REJECT', note: '第一次驳回', revision: 1 });
    // 标签页 A 基于版本 1 重新提交 → 版本 2，再次被驳回
    const second = await apply(u, {
      ...APPLY,
      serviceIntro: '标签页 A 的第二版服务说明',
      expectedRevision: 1,
    });
    expect(second.body.revision).toBe(2);
    await admin.post(url).send({ decision: 'REJECT', note: '第二次驳回', revision: 2 });
    // 标签页 B 仍停留在版本 1
    const stale = await apply(u, {
      ...APPLY,
      serviceIntro: '标签页 B 的旧服务说明',
      expectedRevision: 1,
    });
    expect(stale.status).toBe(409);
    const row = await prismaOf(app).developerProfile.findUniqueOrThrow({ where: { id: body.id } });
    expect([row.revision, row.serviceIntro, row.reviewNote, row.status]).toEqual([
      2,
      '标签页 A 的第二版服务说明',
      '第二次驳回',
      'REJECTED',
    ]);
    // 重新申请缺少版本号同样拒绝；首次申请不能携带版本号
    expect(
      (await apply(u, { ...APPLY, serviceIntro: '这是一次缺少版本号的重新提交' })).status,
    ).toBe(409);
    const fresh = await registerUser(app, 'fresh@example.com');
    expect(
      (await apply(fresh, { ...APPLY, displayName: 'Fresh Co', expectedRevision: 1 })).status,
    ).toBe(409);
  });
});

describe('06 REQ-002 审核绑定申请版本', () => {
  it('驳回后重新提交，旧版本的审核请求返回 409，不授予角色', async () => {
    const u = await registerUser(app, 'stale@example.com');
    const { body } = await apply(u);
    const r1 = await userWithRoles('s1@example.com', ['USER', 'REVIEWER']);
    const r2 = await userWithRoles('s2@example.com', ['USER', 'REVIEWER']);
    const url = `/api/v1/admin/developer-applications/${body.id}/review`;
    // r1、r2 都看到了版本 1；r1 驳回
    expect(
      (await r1.post(url).send({ decision: 'REJECT', note: '请补充说明材料', revision: 1 })).status,
    ).toBe(200);
    const re = await apply(u, {
      ...APPLY,
      serviceIntro: '第二版服务说明，内容已修改',
      expectedRevision: 1,
    });
    expect(re.body.revision).toBe(2);
    // r2 迟到的“通过”仍针对版本 1
    const stale = await r2
      .post(url)
      .send({ decision: 'APPROVE', note: '审核通过同意', revision: 1 });
    expect(stale.status).toBe(409);
    expect((await u.agent.get('/api/v1/users/me')).body.roles).toEqual(['USER']);
    expect(
      (await r2.post(url).send({ decision: 'APPROVE', note: '审核通过同意', revision: 2 })).status,
    ).toBe(200);
    expect((await u.agent.get('/api/v1/users/me')).body.roles).toEqual(['USER', 'DEVELOPER']);
    // 缺少版本号是参数错误
    expect((await r2.post(url).send({ decision: 'APPROVE' })).status).toBe(400);
  });
});

describe('06 REQ-001 资源级访问判定（AT-02）', () => {
  it('已获批的开发者 A 按 ID 访问开发者 B 的资料返回 404；本人与审核员可见', async () => {
    const a = await approvedDeveloper('xa@example.com', 'A Co');
    const b = await approvedDeveloper('xb@example.com', 'B Co');
    expect((await a.agent.get('/api/v1/users/me')).body.roles).toContain('DEVELOPER');

    const cross = await a.agent.get(`/api/v1/developers/${b.profileId}`);
    expect(cross.status).toBe(404);
    expect(cross.body.code).toBe('NOT_FOUND');
    // 与不存在的 ID 返回一致
    const missing = await a.agent.get('/api/v1/developers/00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe(cross.body.message);

    expect((await b.agent.get(`/api/v1/developers/${b.profileId}`)).status).toBe(200);
    const rv = await userWithRoles('xr@example.com', ['USER', 'REVIEWER']);
    expect((await rv.agent.get(`/api/v1/developers/${b.profileId}`)).status).toBe(200);
    expect(
      (await request(app.getHttpServer()).get(`/api/v1/developers/${b.profileId}`)).status,
    ).toBe(401);
  });
});
