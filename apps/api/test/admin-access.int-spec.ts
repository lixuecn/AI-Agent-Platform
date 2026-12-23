import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '@agent-studio/contracts';
import { type Ctx, setup } from './acceptance-fixtures.js';
import { staff } from './admin-fixtures.js';
import { createTestApp, prismaOf } from './helpers.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let c: Ctx;
let s: Awaited<ReturnType<typeof staff>>;
beforeEach(async () => {
  c = await setup(app, 'adm-acc');
  s = await staff(app, 'acc');
});
const db = () => prismaOf(app);

type Role = 'admin' | 'reviewer' | 'operator' | 'user';
/** 只读接口 → 允许的角色（REQ-001 权限矩阵） */
const MATRIX: [string, Role[]][] = [
  ['/api/v1/admin/users', ['admin']],
  ['/api/v1/admin/agents/review-queue', ['admin', 'reviewer']],
  ['/api/v1/admin/developer-applications', ['admin', 'reviewer']],
  ['/api/v1/admin/runs', ['admin', 'operator']],
  ['/api/v1/admin/invocations', ['admin', 'operator']],
  ['/api/v1/admin/health', ['admin', 'operator']],
  ['/api/v1/admin/alerts', ['admin', 'operator']],
  ['/api/v1/admin/credits/reconcile', ['admin']],
  ['/api/v1/admin/manual-cases', ['admin']],
  ['/api/v1/admin/review-reports', ['admin']],
  ['/api/v1/admin/audit-logs', ['admin']],
];

describe('18 REQ-001 权限矩阵', () => {
  it('每个管理接口：允许的角色 200，其他角色 403，未登录 401', async () => {
    for (const [url, allowed] of MATRIX) {
      for (const role of ['admin', 'reviewer', 'operator', 'user'] as Role[]) {
        const res = await s[role].agent.get(url);
        expect([url, role, res.status]).toEqual([url, role, allowed.includes(role) ? 200 : 403]);
      }
      expect((await request(app.getHttpServer()).get(url)).status).toBe(401);
    }
  });

  it('写操作同样按矩阵：OPERATOR 不能调整积分、不能停用用户；REVIEWER 不能取消执行', async () => {
    const adjust = {
      userId: c.user.userId,
      delta: 10,
      businessKey: 'acc-adjust-1',
      reason: '运营补偿积分',
    };
    expect((await s.operator.post('/api/v1/admin/credits/adjust').send(adjust)).status).toBe(403);
    expect((await s.reviewer.post('/api/v1/admin/credits/adjust').send(adjust)).status).toBe(403);
    expect(
      (
        await s.operator
          .post(`/api/v1/admin/users/${c.user.userId}/disable`)
          .send({ reason: '违规账户处理' })
      ).status,
    ).toBe(403);
    expect(
      (
        await s.reviewer
          .post(`/api/v1/admin/runs/${c.user.userId}/cancel`)
          .send({ reason: '运维取消执行' })
      ).status,
    ).toBe(403);
    expect(
      (
        await s.reviewer
          .post('/api/v1/admin/alerts/ack')
          .send({ kind: 'RUN_FAILED', key: 'X', reason: '已处理告警' })
      ).status,
    ).toBe(403);
    // 余额未变
    expect(
      (await db().creditAccount.findUniqueOrThrow({ where: { userId: c.user.userId } })).available,
    ).toBe(1000);
  });
});

describe('18 REQ-001 理由与审计', () => {
  const auditOf = (action: string) =>
    db().auditLog.findMany({ where: { action }, orderBy: { createdAt: 'asc' } });

  it('写操作缺少理由或理由过短 → 400，不执行；拦截器记录失败结果', async () => {
    const url = `/api/v1/admin/users/${c.user.userId}/disable`;
    for (const body of [{}, { reason: '短' }, { reason: '    空白     ' }]) {
      const res = await s.admin.post(url).send(body);
      expect(res.status).toBe(400);
      expect(res.body.details[0].path).toBe('reason');
    }
    expect((await db().user.findUniqueOrThrow({ where: { id: c.user.userId } })).status).toBe(
      'ACTIVE',
    );
    const logs = await auditOf('admin.user.disable');
    expect(logs).toHaveLength(3);
    expect(
      logs.every((l) => (l.metadata as { result: string }).result === 'VALIDATION_FAILED'),
    ).toBe(true);
  });

  it('写操作成功：admin.<动作> 审计含操作者、资源、请求 ID、理由、请求摘要与结果；领域审计同时保留', async () => {
    const res = await s.admin
      .post(`/api/v1/admin/users/${c.user.userId}/disable`)
      .set('X-Request-Id', 'req-admin-disable-1')
      .send({ reason: '账户存在违规行为' });
    expect(res.status).toBe(204);
    const [log] = await auditOf('admin.user.disable');
    expect(log).toMatchObject({
      actorId: s.admin.userId,
      resourceType: 'user',
      resourceId: c.user.userId,
      requestId: 'req-admin-disable-1',
      metadata: { reason: '账户存在违规行为', result: 'SUCCEEDED', request: {} },
    });
    const [domain] = await auditOf('user.disable');
    expect(domain).toMatchObject({
      actorId: s.admin.userId,
      metadata: { reason: '账户存在违规行为' },
    });
  });

  it('CR I-02：已登录但越权的管理写操作 → 403，审计记录操作者、资源、请求 ID 与 FORBIDDEN', async () => {
    const res = await s.operator
      .post(`/api/v1/admin/users/${c.user.userId}/disable`)
      .set('X-Request-Id', 'req-forbidden-1')
      .send({ reason: '越权尝试停用用户' });
    expect(res.status).toBe(403);
    const [log] = await auditOf('admin.user.disable');
    expect(log).toMatchObject({
      actorId: s.operator.userId,
      resourceType: 'user',
      resourceId: c.user.userId,
      requestId: 'req-forbidden-1',
      metadata: { reason: '越权尝试停用用户', result: 'FORBIDDEN' },
    });
    // 只读接口越权不写审计（列表无敏感数据）；未登录（401）没有操作者，不写
    await s.operator.agent.get('/api/v1/admin/users').expect(403);
    await request(app.getHttpServer()).get('/api/v1/admin/users').expect(401);
    expect(await db().auditLog.count({ where: { action: { startsWith: 'admin.' } } })).toBe(1);
    // R2-I03：同一操作者同一动作窗口内的重复越权只写首条审计（防止借 403 持续写库）
    for (let i = 0; i < 5; i++)
      await s.operator
        .post(`/api/v1/admin/users/${c.user.userId}/disable`)
        .send({ reason: '越权尝试停用用户' })
        .expect(403);
    await s.operator.agent.get(`/api/v1/admin/users/${c.user.userId}`).expect(403);
    await s.operator.agent.get(`/api/v1/admin/users/${c.user.userId}`).expect(403);
    expect(await db().auditLog.count({ where: { action: 'admin.user.disable' } })).toBe(1);
    expect(await db().auditLog.count({ where: { action: 'admin.read.user.detail' } })).toBe(1);
  });

  it('CR I-04：审计只记白名单字段——请求中多余的正文、凭据字段（即使校验失败）不进入审计与审计查询', async () => {
    const secret = 'SECRET-INPUT-正文-xyz';
    const res = await s.admin.post('/api/v1/admin/credits/adjust').send({
      userId: c.user.userId,
      delta: 10,
      businessKey: 'ops-whitelist-0001',
      reason: '补偿积分测试',
      inputText: secret,
      attachmentContent: secret,
      token: secret,
    });
    expect(res.status).toBe(400);
    await s.admin.agent.get(`/api/v1/admin/users/${c.user.userId}?outputText=${secret}`);
    const rows = await db().auditLog.findMany({ where: { action: { startsWith: 'admin.' } } });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(rows)).not.toContain(secret);
    const [adjust] = await auditOf('admin.credits.adjust');
    expect(adjust!.metadata).toMatchObject({
      result: 'VALIDATION_FAILED',
      request: { userId: c.user.userId, delta: 10, businessKey: 'ops-whitelist-0001' },
    });
    const listed = await s.admin.agent.get('/api/v1/admin/audit-logs?action=admin.').expect(200);
    expect(JSON.stringify(listed.body)).not.toContain(secret);
  });

  it('写操作业务失败：审计记录错误码（不能停用自己 → CONFLICT）', async () => {
    const res = await s.admin
      .post(`/api/v1/admin/users/${s.admin.userId}/disable`)
      .send({ reason: '测试停用自己' });
    expect(res.status).toBe(409);
    const [log] = await auditOf('admin.user.disable');
    expect((log!.metadata as { result: string }).result).toBe('CONFLICT');
  });

  it('敏感读取写 admin.read.* 审计（用户详情、执行详情、他人积分流水、审计查询）', async () => {
    await s.admin.agent.get(`/api/v1/admin/users/${c.user.userId}`).expect(200);
    await s.admin.agent.get(`/api/v1/admin/credits/ledger?userId=${c.user.userId}`).expect(200);
    await s.admin.agent.get('/api/v1/admin/audit-logs?action=admin.').expect(200);
    const actions = (
      await db().auditLog.findMany({
        where: { actorId: s.admin.userId, action: { startsWith: 'admin.read.' } },
        orderBy: { createdAt: 'asc' },
      })
    ).map((l) => [l.action, l.resourceId]);
    expect(actions).toEqual([
      ['admin.read.user.detail', c.user.userId],
      ['admin.read.credits.ledger', null],
      ['admin.read.audit.query', null],
    ]);
  });

  it('响应按白名单输出：用户接口不含密码哈希与头像对象键', async () => {
    const list = await s.admin.agent.get('/api/v1/admin/users').expect(200);
    const detail = await s.admin.agent.get(`/api/v1/admin/users/${c.user.userId}`).expect(200);
    for (const body of [list.body, detail.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toMatch(/passwordHash|password_hash|avatarKey|\$argon2/);
    }
    expect(detail.body).toMatchObject({
      id: c.user.userId,
      status: 'ACTIVE',
      credits: { available: 1000, held: 0 },
      jobCount: 0,
    });
  });

  it('审计日志只读：没有修改与删除接口', async () => {
    const [any] = await db().auditLog.findMany({ take: 1 });
    const id = any?.id ?? '00000000-0000-4000-8000-000000000000';
    const agent = s.admin.agent;
    for (const res of [
      await agent.delete(`/api/v1/admin/audit-logs/${id}`).set(CSRF_HEADER, s.admin.csrf),
      await s.admin.patch(`/api/v1/admin/audit-logs/${id}`).send({}),
      await s.admin.put(`/api/v1/admin/audit-logs/${id}`).send({}),
    ])
      expect(res.status).toBe(404);
  });
});
