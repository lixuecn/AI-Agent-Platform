import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { balance, type Ctx, finish, orderAgent, publish, setup } from './acceptance-fixtures.js';
import { makeUnknown, staff } from './admin-fixtures.js';
import { AuditService } from '../src/audit/audit.service.js';
import { platformOutcomeCounts } from '@agent-studio/service-governance';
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
  c = await setup(app, 'adm-runs');
  s = await staff(app, 'runs');
});
const db = () => prismaOf(app);
const REASON = '运维人工处理执行';

describe('18 REQ-004 执行查询', () => {
  it('按 Job / Run / Invocation ID、用户、Agent、状态筛选；游标分页；摘要不含输入输出', async () => {
    const agentId = await publish(c, 50, { name: '查询服务' });
    const a = await orderAgent(c, agentId, 100);
    const b = await orderAgent(c, agentId, 100);
    await finish(c, a.runId, 'fail');
    const invId = await makeUnknown(app, b.runId);
    const ids = async (q: string) =>
      (await s.operator.agent.get(`/api/v1/admin/runs?${q}`).expect(200)).body.items.map(
        (r: { id: string }) => r.id,
      );
    expect(await ids(`id=${a.jobId}`)).toEqual([a.runId]);
    expect(await ids(`id=${b.runId}`)).toEqual([b.runId]);
    expect(await ids(`id=${invId}`)).toEqual([b.runId]);
    expect(await ids(`userId=${c.user.userId}`)).toEqual([b.runId, a.runId]);
    expect(await ids(`agentId=${agentId}&status=FAILED`)).toEqual([a.runId]);
    expect(await ids('status=UNKNOWN_OUTCOME')).toEqual([b.runId]);
    const p1 = (await s.operator.agent.get('/api/v1/admin/runs?limit=1').expect(200)).body;
    expect(p1.items).toHaveLength(1);
    expect(p1.items[0]).toMatchObject({
      id: b.runId,
      jobTitle: '写一段文案',
      ownerEmail: expect.stringContaining('@example.com'),
      agentNames: ['查询服务'],
      holdCredits: 100,
      status: 'UNKNOWN_OUTCOME',
    });
    const p2 = (
      await s.operator.agent.get(`/api/v1/admin/runs?limit=1&cursor=${p1.nextCursor}`).expect(200)
    ).body;
    expect([p2.items.map((r: { id: string }) => r.id), p2.nextCursor]).toEqual([[a.runId], null]);
    expect((await s.operator.agent.get('/api/v1/admin/runs?cursor=abc')).status).toBe(400);
    expect(JSON.stringify(p1)).not.toContain('新品咖啡');
  });

  it('详情：节点、调用与尝试摘要、事件摘要、冻结；不含输入、输出与外部原始响应', async () => {
    const agentId = await publish(c, 50);
    const { runId } = await orderAgent(c, agentId, 100);
    const invId = await makeUnknown(app, runId, { statusCode: 504 });
    const res = await s.operator.agent.get(`/api/v1/admin/runs/${runId}`).expect(200);
    expect(res.body).toMatchObject({
      id: runId,
      status: 'UNKNOWN_OUTCOME',
      jobStatus: 'RUNNING',
      hold: { status: 'HELD', amount: 100, consumed: null },
      nodes: [
        {
          status: 'RUNNING',
          quotedCredits: 50,
          invocation: {
            id: invId,
            status: 'UNKNOWN',
            errorCode: 'AGENT_TIMEOUT',
            attempts: [
              { attemptNo: 1, statusCode: 504, errorCode: 'AGENT_TIMEOUT', latencyMs: 30000 },
            ],
            reconciliation: null,
          },
        },
      ],
    });
    expect(res.body.events.map((e: { type: string }) => e.type)).toContain('run.unknown_outcome');
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/新品咖啡|inputDigest|idempotencyKey|leaseFence|outputText|requestId/);
    expect((await s.operator.agent.get(`/api/v1/admin/runs/${c.user.userId}`)).status).toBe(404);
  });

  it('调用列表：按状态筛选待核对（UNKNOWN）', async () => {
    const agentId = await publish(c, 10);
    const { runId } = await orderAgent(c, agentId, 50);
    const invId = await makeUnknown(app, runId);
    const res = await s.admin.agent.get('/api/v1/admin/invocations?status=UNKNOWN').expect(200);
    expect(res.body.items.map((i: { id: string; runId: string }) => [i.id, i.runId])).toEqual([
      [invId, runId],
    ]);
    expect((await s.admin.agent.get('/api/v1/admin/invocations?status=FAILED')).body.items).toEqual(
      [],
    );
    // 按创建时间筛选（第二批：17 工作台卡片跳转带日期范围）
    const range = (from: number, to: number) =>
      `from=${encodeURIComponent(new Date(Date.now() + from).toISOString())}&to=${encodeURIComponent(
        new Date(Date.now() + to).toISOString(),
      )}`;
    const inRange = await s.admin.agent
      .get(`/api/v1/admin/invocations?status=UNKNOWN&${range(-3_600_000, 60_000)}`)
      .expect(200);
    expect(inRange.body.items.map((i: { id: string }) => i.id)).toEqual([invId]);
    const before = await s.admin.agent
      .get(`/api/v1/admin/invocations?${range(-7_200_000, -3_600_000)}`)
      .expect(200);
    expect(before.body.items).toEqual([]);
    expect((await s.admin.agent.get('/api/v1/admin/invocations?from=yesterday')).status).toBe(400);
    // 指定调用（R2-I01：页面跟踪核对生效）：同状态的两条调用按 ID 各自只返回本条；与 outcome 互斥（R3-A01）
    const { runId: runId2 } = await orderAgent(c, agentId, 50);
    const invId2 = await makeUnknown(app, runId2);
    for (const id of [invId, invId2]) {
      const one = await s.admin.agent.get(`/api/v1/admin/invocations?id=${id}`).expect(200);
      expect(one.body.items.map((i: { id: string }) => i.id)).toEqual([id]);
    }
    const missing = await s.admin.agent
      .get('/api/v1/admin/invocations?id=00000000-0000-4000-8000-000000000000')
      .expect(200);
    expect(missing.body.items).toEqual([]);
    const other = await s.admin.agent
      .get(`/api/v1/admin/invocations?id=${invId}&status=FAILED`)
      .expect(200);
    expect(other.body.items).toEqual([]);
    expect(
      (await s.admin.agent.get(`/api/v1/admin/invocations?id=${invId}&outcome=unknown`)).status,
    ).toBe(400);
    expect((await s.admin.agent.get('/api/v1/admin/invocations?id=nope')).status).toBe(400);
  });
});

describe('18 REQ-004 受控取消', () => {
  it('管理员（非本人）取消排队中的执行：走 13 取消流程、冻结释放、写审计；已结束的执行不能取消', async () => {
    const agentId = await publish(c, 50);
    const { jobId, runId } = await orderAgent(c, agentId, 100);
    const res = await s.operator
      .post(`/api/v1/admin/runs/${runId}/cancel`)
      .send({ reason: REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ runId, status: 'CANCELLED' });
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('CANCELLED');
    expect(await balance(c)).toEqual({ available: 1000, held: 0 });
    const log = await db().auditLog.findFirstOrThrow({ where: { action: 'admin.run.cancel' } });
    expect(log).toMatchObject({
      actorId: s.operator.userId,
      resourceId: runId,
      metadata: { reason: REASON, result: 'SUCCEEDED' },
    });
    // 领域审计在取消事务内记录理由与前后状态（CR I-03）
    expect(
      await db().auditLog.findFirstOrThrow({ where: { action: 'run.cancel', resourceId: runId } }),
    ).toMatchObject({
      actorId: s.operator.userId,
      metadata: { reason: REASON, from: 'QUEUED', to: 'CANCELLED' },
    });
    const again = await s.operator
      .post(`/api/v1/admin/runs/${runId}/cancel`)
      .send({ reason: REASON });
    expect(again.status).toBe(409);
    // 结果待核对的执行不能取消（只能核对）
    const other = await orderAgent(c, agentId, 100);
    await makeUnknown(app, other.runId);
    expect(
      (await s.admin.post(`/api/v1/admin/runs/${other.runId}/cancel`).send({ reason: REASON }))
        .status,
    ).toBe(409);
  });
});

describe('18 CR I-03 审计写入失败', () => {
  it('取消已提交后管理审计写入失败：仍返回成功（不把已生效操作报告为失败），领域审计已随事务保存', async () => {
    const agentId = await publish(c, 50);
    const { jobId, runId } = await orderAgent(c, agentId, 100);
    const audit = app.get(AuditService);
    const original = audit.record.bind(audit);
    const spy = vi
      .spyOn(audit, 'record')
      .mockImplementation((entry, tx) =>
        entry.action === 'admin.run.cancel'
          ? Promise.reject(new Error('审计库瞬时故障'))
          : original(entry, tx),
      );
    try {
      const res = await s.operator
        .post(`/api/v1/admin/runs/${runId}/cancel`)
        .send({ reason: REASON });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ runId, status: 'CANCELLED' });
    } finally {
      spy.mockRestore();
    }
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('CANCELLED');
    expect(await db().auditLog.count({ where: { action: 'run.cancel', resourceId: runId } })).toBe(
      1,
    );
  });
});

describe('18 REQ-004.02 未知结果核对（接口）', () => {
  const url = (id: string) => `/api/v1/admin/invocations/${id}/reconcile`;
  const body = (resolution: 'failed' | 'succeeded', extra: Record<string, unknown> = {}) => ({
    resolution,
    evidence: '服务方工单 #42 确认未执行',
    reason: REASON,
    ...extra,
  });

  it('判定失败：Run 失败、冻结释放、任务失败；审计含证据；重复核对 409', async () => {
    const agentId = await publish(c, 50);
    const { jobId, runId } = await orderAgent(c, agentId, 100);
    const invId = await makeUnknown(app, runId);
    expect(await balance(c)).toEqual({ available: 900, held: 100 });
    const res = await s.operator.post(url(invId)).send(body('failed'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      resolution: 'failed',
      status: 'APPLIED',
      actorId: s.operator.userId,
    });
    expect(await db().run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'RECONCILED_FAILED',
    });
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('FAILED');
    expect(await balance(c)).toEqual({ available: 1000, held: 0 });
    const domain = await db().auditLog.findFirstOrThrow({
      where: { action: 'invocation.reconcile' },
    });
    expect(domain).toMatchObject({
      actorId: s.operator.userId,
      resourceId: invId,
      metadata: {
        resolution: 'failed',
        status: 'APPLIED',
        evidence: '服务方工单 #42 确认未执行',
        reason: REASON,
      },
    });
    const admin = await db().auditLog.findFirstOrThrow({
      where: { action: 'admin.invocation.reconcile' },
    });
    expect(admin.metadata).toMatchObject({
      result: 'SUCCEEDED',
      // 证据由领域审计记录；管理审计的请求摘要只含白名单字段（CR I-04）
      request: { resolution: 'failed' },
    });
    // 用户端可以看到核对事件
    const events = (
      await db().runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })
    ).map((e) => e.type);
    expect(events).toEqual(
      expect.arrayContaining(['invocation.reconciled', 'run.failed', 'credit.updated']),
    );
    const again = await s.operator.post(url(invId)).send(body('failed'));
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('CONFLICT');
  });

  it('判定成功：记 PENDING 并投递查询；没有外部任务号且未提供时拒绝', async () => {
    const agentId = await publish(c, 50);
    const { runId } = await orderAgent(c, agentId, 100);
    const invId = await makeUnknown(app, runId, { externalTaskId: null });
    const no = await s.admin.post(url(invId)).send(body('succeeded'));
    expect(no.status).toBe(409);
    expect(no.body.code).toBe('INVALID_STATE');
    const ok = await s.admin.post(url(invId)).send(body('succeeded', { externalTaskId: 'task-x' }));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ resolution: 'succeeded', status: 'PENDING', appliedAt: null });
    expect(
      await db().outboxEvent.count({
        where: { topic: 'invocation-reconcile', dedupKey: `reconcile:${ok.body.id}` },
      }),
    ).toBe(1);
    // 进行中时不能再提交（包括改判失败）
    expect((await s.admin.post(url(invId)).send(body('failed'))).status).toBe(409);
    // 冻结与状态在查询结果出来前不变
    expect((await db().run.findUniqueOrThrow({ where: { id: runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    const detail = await s.admin.agent.get(`/api/v1/admin/runs/${runId}`).expect(200);
    expect(detail.body.nodes[0].invocation.reconciliation).toMatchObject({ status: 'PENDING' });
  });

  it('参数校验：证据过短或多余字段 400；不存在 404；REVIEWER 403', async () => {
    const agentId = await publish(c, 50);
    const { runId } = await orderAgent(c, agentId, 100);
    const invId = await makeUnknown(app, runId);
    expect((await s.admin.post(url(invId)).send(body('failed', { evidence: '短' }))).status).toBe(
      400,
    );
    expect((await s.admin.post(url(invId)).send(body('failed', { extra: 1 }))).status).toBe(400);
    expect((await s.reviewer.post(url(invId)).send(body('failed'))).status).toBe(403);
    expect((await s.admin.post(url(c.user.userId)).send(body('failed'))).status).toBe(404);
  });

  it('因取消转入结果不明（以取消请求为准）：判定失败后按取消收尾；只有错误码而没有取消请求的按失败收尾', async () => {
    const agentId = await publish(c, 50);
    const { jobId, runId } = await orderAgent(c, agentId, 100);
    const invId = await makeUnknown(app, runId, { cancelRequested: true });
    expect((await s.admin.post(url(invId)).send(body('failed'))).status).toBe(200);
    expect((await db().run.findUniqueOrThrow({ where: { id: runId } })).status).toBe('CANCELLED');
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('CANCELLED');
    expect(await balance(c)).toEqual({ available: 1000, held: 0 });
    // R2-S01 / R3-S01：新代码只认取消时刻（历史记录由迁移 20261228100000 补齐取消来源，见 worker reconcile 测试）
    const other = await orderAgent(c, agentId, 100);
    const inv2 = await makeUnknown(app, other.runId, { errorCode: 'CANCEL_OUTCOME_UNKNOWN' });
    expect((await s.admin.post(url(inv2)).send(body('failed'))).status).toBe(200);
    expect((await db().run.findUniqueOrThrow({ where: { id: other.runId } })).status).toBe(
      'FAILED',
    );
  });
});

describe('18 第二批 CR I-01 调用列表按平台结果口径（与工作台计数一致）', () => {
  const reconcileFailed = (invId: string) =>
    s.admin
      .post(`/api/v1/admin/invocations/${invId}/reconcile`)
      .send({ resolution: 'failed', evidence: '服务方确认未执行', reason: REASON })
      .expect(200);
  const ids = (body: { items: { id: string }[] }) => body.items.map((i) => i.id);

  it('取消后核对失败、零尝试不计；超时计入失败；与 platformOutcomeCounts 一致；时间两端精确包含', async () => {
    const agentId = await publish(c, 10);
    const mk = async (o: Parameters<typeof makeUnknown>[2] = {}) =>
      makeUnknown(app, (await orderAgent(c, agentId, 50)).runId, o);
    const unknown = await mk();
    const cancelled = await mk({ cancelRequested: true });
    await reconcileFailed(cancelled);
    const failed = await mk();
    await reconcileFailed(failed);
    const zero = await mk();
    await reconcileFailed(zero);
    await db().agentInvocation.update({ where: { id: zero }, data: { attemptCount: 0 } });
    const timedOut = await mk();
    await reconcileFailed(timedOut);
    await db().agentInvocation.update({
      where: { id: timedOut },
      data: { errorCode: 'AGENT_TIMEOUT' },
    });
    // 固定创建时间，便于断言顺序与时间端点
    const T = new Date(Date.now() - 600_000);
    const at = (ms: number) => new Date(T.getTime() + ms);
    for (const [id, ms] of [
      [unknown, 0],
      [cancelled, 1000],
      [failed, 2000],
      [zero, 3000],
      [timedOut, 4000],
    ] as const)
      await db().agentInvocation.update({ where: { id }, data: { createdAt: at(ms) } });

    const get = async (q: string) =>
      (await s.operator.agent.get(`/api/v1/admin/invocations?${q}`).expect(200)).body;
    const iso = (d: Date) => encodeURIComponent(d.toISOString());
    const range = `from=${iso(T)}&to=${iso(at(4000))}`;

    expect(ids(await get(`outcome=failed&${range}`))).toEqual([timedOut, failed]);
    expect(ids(await get(`outcome=unknown&${range}`))).toEqual([unknown]);
    // 原状态筛选语义不变：取消后核对失败与零尝试仍是 FAILED
    expect(ids(await get(`status=FAILED&${range}`)).sort()).toEqual(
      [cancelled, failed, zero, timedOut].sort(),
    );
    const counts = await platformOutcomeCounts(db(), T, at(4000));
    expect(counts).toEqual({ failed: 2, unknown: 1 });

    // 时间端点：from / to 等于创建时间时包含，相差 1 毫秒时不包含（outcome 与 status 两条路径）
    for (const filter of ['outcome=failed', 'status=FAILED']) {
      expect(ids(await get(`${filter}&from=${iso(at(4000))}&to=${iso(at(4000))}`))).toEqual([
        timedOut,
      ]);
      expect(ids(await get(`${filter}&from=${iso(at(4001))}`))).toEqual([]);
      expect(ids(await get(`${filter}&from=${iso(at(2000))}&to=${iso(at(3999))}`))).not.toContain(
        timedOut,
      );
    }
    // 跨时区写法表示同一时刻
    const plus8 = new Date(at(4000).getTime() + 8 * 3_600_000).toISOString().replace('Z', '+08:00');
    expect(
      ids(await get(`outcome=failed&from=${encodeURIComponent(plus8)}&to=${iso(at(4000))}`)),
    ).toEqual([timedOut]);

    // 游标分页（outcome 路径）
    const p1 = await get(`outcome=failed&${range}&limit=1`);
    expect(ids(p1)).toEqual([timedOut]);
    const p2 = await get(`outcome=failed&${range}&limit=1&cursor=${p1.nextCursor}`);
    expect([ids(p2), p2.nextCursor]).toEqual([[failed], null]);

    // 与 status 二选一
    expect(
      (await s.operator.agent.get('/api/v1/admin/invocations?outcome=failed&status=FAILED')).status,
    ).toBe(400);
  });
});
