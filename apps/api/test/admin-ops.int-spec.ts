import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { balance, type Ctx, finish, orderAgent, publish, setup } from './acceptance-fixtures.js';
import { makeUnknown, staff } from './admin-fixtures.js';
import { createTestApp, prismaOf } from './helpers.js';
import { insertPublished } from './market-fixtures.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let c: Ctx;
let s: Awaited<ReturnType<typeof staff>>;
beforeEach(async () => {
  c = await setup(app, 'adm-ops');
  s = await staff(app, 'ops');
});
const db = () => prismaOf(app);
const REASON = '管理员人工处理';

describe('18 REQ-002.01 用户', () => {
  it('关键字、角色、状态筛选与分页；停用后会话失效、可再启用；不能停用自己', async () => {
    const list = async (q: string) =>
      (await s.admin.agent.get(`/api/v1/admin/users?${q}`).expect(200)).body;
    expect((await list('role=OPERATOR')).items.map((u: { id: string }) => u.id)).toEqual([
      s.operator.userId,
    ]);
    const kw = (await db().user.findUniqueOrThrow({ where: { id: c.user.userId } })).email;
    expect((await list(`keyword=${encodeURIComponent(kw.toUpperCase())}`)).items).toHaveLength(1);
    const page = await list('pageSize=2&page=1');
    expect(page.items).toHaveLength(2);
    expect(page.total).toBeGreaterThanOrEqual(6);

    await s.admin
      .post(`/api/v1/admin/users/${c.user.userId}/disable`)
      .send({ reason: REASON })
      .expect(204);
    expect((await list('status=DISABLED')).items.map((u: { id: string }) => u.id)).toEqual([
      c.user.userId,
    ]);
    expect((await c.user.agent.get('/api/v1/users/me')).status).toBe(401);
    await s.admin
      .post(`/api/v1/admin/users/${c.user.userId}/enable`)
      .send({ reason: '申诉通过恢复' })
      .expect(204);
    expect((await db().user.findUniqueOrThrow({ where: { id: c.user.userId } })).status).toBe(
      'ACTIVE',
    );
    expect(
      await db().auditLog.findFirst({
        where: { action: 'user.enable', resourceId: c.user.userId },
      }),
    ).toMatchObject({ metadata: { reason: '申诉通过恢复' } });
    expect(
      (await s.admin.post(`/api/v1/admin/users/${s.admin.userId}/disable`).send({ reason: REASON }))
        .status,
    ).toBe(409);
  });
});

describe('18 REQ-006 积分管理', () => {
  it('调整：余额与流水一致、同一业务键只生效一次、不得扣成负数；冲正只一次；查看任意用户流水', async () => {
    const url = '/api/v1/admin/credits/adjust';
    const add = {
      userId: c.user.userId,
      delta: 50,
      businessKey: 'ops-adjust-0001',
      reason: '活动补偿积分',
    };
    const r1 = await s.admin.post(url).send(add);
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect((await s.admin.post(url).send(add)).body.id).toBe(r1.body.id);
    expect(await balance(c)).toEqual({ available: 1050, held: 0 });
    // 管理审计：首次 SUCCEEDED、重放 REPLAYED（R2-I02）
    expect(
      (
        await db().auditLog.findMany({
          where: { action: 'admin.credits.adjust' },
          orderBy: { createdAt: 'asc' },
        })
      ).map((l) => (l.metadata as { result: string }).result),
    ).toEqual(['SUCCEEDED', 'REPLAYED']);
    // 同一业务键不同参数
    expect((await s.admin.post(url).send({ ...add, delta: 60 })).status).toBe(409);
    // 扣成负数
    const neg = await s.admin.post(url).send({
      userId: c.user.userId,
      delta: -5000,
      businessKey: 'ops-adjust-0002',
      reason: '扣减测试积分',
    });
    expect(neg.status).toBe(402);
    expect(await balance(c)).toEqual({ available: 1050, held: 0 });

    const rev = await s.admin
      .post('/api/v1/admin/credits/reverse')
      .send({ ledgerId: r1.body.id, reason: '补偿发放错误' });
    expect(rev.status, JSON.stringify(rev.body)).toBe(200);
    expect(rev.body).toMatchObject({
      deltaAvailable: -50,
      reversalOf: r1.body.id,
      replayed: false,
    });
    const again = await s.admin
      .post('/api/v1/admin/credits/reverse')
      .send({ ledgerId: r1.body.id, reason: '补偿发放错误' });
    expect(again.body).toMatchObject({ id: rev.body.id, replayed: true });
    expect(await balance(c)).toEqual({ available: 1000, held: 0 });
    expect(await db().auditLog.count({ where: { action: 'credits.reverse' } })).toBe(1);

    const ledger = await s.admin.agent
      .get(`/api/v1/admin/credits/ledger?userId=${c.user.userId}`)
      .expect(200);
    expect(ledger.body.items.map((e: { type: string }) => e.type)).toEqual([
      'REVERSAL',
      'ADMIN_ADJUST',
      'GRANT_SIGNUP',
    ]);
    // 奖励流水（无记录时为空）
    const rewards = await s.admin.agent
      .get(`/api/v1/admin/rewards/ledger?developerId=${c.devId}`)
      .expect(200);
    expect(rewards.body.items).toEqual([]);
  });

  it('CR S-04：调整不能占用系统流水业务键；冲正业务键被其他流水占用时不假装已冲正', async () => {
    const url = '/api/v1/admin/credits/adjust';
    const r1 = await s.admin.post(url).send({
      userId: c.user.userId,
      delta: 30,
      businessKey: 'ops-adjust-s04-1',
      reason: '活动补偿积分',
    });
    expect(r1.status).toBe(200);
    for (const businessKey of [
      `reversal:${r1.body.id}`,
      `release:${randomUUID()}`,
      `settle:${randomUUID()}`,
      `HOLD:${randomUUID()}`,
      `signup:${c.user.userId}`,
    ]) {
      const res = await s.admin
        .post(url)
        .send({ userId: c.user.userId, delta: 5, businessKey, reason: '占用系统业务键' });
      expect(res.status, businessKey).toBe(400);
    }
    expect(await balance(c)).toEqual({ available: 1030, held: 0 });
    // 历史数据中冲正业务键已被其他类型的流水占用（新接口无法再制造）：冲正返回冲突而不是“已冲正”
    const r2 = await s.admin.post(url).send({
      userId: c.user.userId,
      delta: 20,
      businessKey: 'ops-adjust-s04-2',
      reason: '活动补偿积分',
    });
    await db().creditLedger.create({
      data: {
        userId: c.user.userId,
        businessKey: `reversal:${r2.body.id}`,
        type: 'ADMIN_ADJUST',
        deltaAvailable: 0,
        deltaHeld: 0,
        reason: '历史数据',
      },
    });
    const rev = await s.admin
      .post('/api/v1/admin/credits/reverse')
      .send({ ledgerId: r2.body.id, reason: '补偿发放错误' });
    expect(rev.status).toBe(409);
    expect(await balance(c)).toEqual({ available: 1050, held: 0 });
  });

  it('对账：一致时为空；人为制造账户差异后显示', async () => {
    expect((await s.admin.agent.get('/api/v1/admin/credits/reconcile').expect(200)).body).toEqual(
      [],
    );
    await db()
      .$executeRaw`UPDATE credit_accounts SET available = available + 7 WHERE user_id = ${c.user.userId}::uuid`;
    const diffs = (await s.admin.agent.get('/api/v1/admin/credits/reconcile').expect(200)).body;
    expect(diffs).toEqual([
      expect.objectContaining({
        source: 'credits',
        kind: 'ACCOUNT_MISMATCH',
        subjectId: c.user.userId,
        detail: expect.objectContaining({ available: 1007, ledgerAvailable: 1000 }),
      }),
    ]);
  });
});

describe('18 REQ-007 人工处理与举报', () => {
  it('人工处理队列：超期待验收的处理单与服务被禁用的结果不明 Run；处理后用户端可见结果与意见', async () => {
    const agentId = await publish(c, 50);
    const { jobId, runId } = await orderAgent(c, agentId, 100);
    await finish(c, runId);
    const kase = await db().reviewCase.create({
      data: { jobId, runId, kind: 'OVERDUE', status: 'MANUAL', escalatedAt: new Date() },
    });
    const other = await orderAgent(c, agentId, 100);
    await makeUnknown(app, other.runId);
    await db().agent.update({
      where: { id: agentId },
      data: {
        status: 'DISABLED',
        disabledAt: new Date(),
        disabledReason: '风险处置',
        disabledFromStatus: 'PUBLISHED',
      },
    });

    const q = (await s.admin.agent.get('/api/v1/admin/manual-cases').expect(200)).body;
    expect(q.cases.map((x: { id: string }) => x.id)).toEqual([kase.id]);
    expect(q.disabledRuns.map((r: { id: string }) => r.id)).toEqual([other.runId]);

    const res = await s.admin
      .post(`/api/v1/admin/manual-cases/${kase.id}/handle`)
      .send({ action: 'refund', reason: '服务方超期未交付全额退还' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ caseId: kase.id, status: 'REFUNDED', replayed: false });
    expect(await db().reviewCase.findUniqueOrThrow({ where: { id: kase.id } })).toMatchObject({
      status: 'REFUNDED',
      note: '服务方超期未交付全额退还',
      handledBy: s.admin.userId,
    });
    const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    expect(JSON.stringify(view.body)).toContain('服务方超期未交付全额退还');
    // 重复处理同一动作只生效一次
    const again = await s.admin
      .post(`/api/v1/admin/manual-cases/${kase.id}/handle`)
      .send({ action: 'refund', reason: '服务方超期未交付全额退还' });
    expect(again.body.replayed).toBe(true);
  });

  it('举报列表按评价聚合；隐藏后公开列表不显示、评分统计排除；恢复后重新显示；写审计', async () => {
    const agentId = await publish(c, 10);
    const { jobId } = await orderAgent(c, agentId, 50);
    const review = await db().agentReview.create({
      data: { jobId, agentId, reviewerId: c.user.userId, rating: 1, comment: '刷差评内容' },
    });
    const rollups = vi.spyOn(Queue.prototype, 'add');
    await s.user
      .post(`/api/v1/reviews/${review.id}/report`)
      .send({ reason: '恶意差评' })
      .expect(204);
    await s.operator
      .post(`/api/v1/reviews/${review.id}/report`)
      .send({ reason: '与事实不符' })
      .expect(204);
    const reports = (await s.admin.agent.get('/api/v1/admin/review-reports').expect(200)).body;
    expect(reports).toEqual([
      expect.objectContaining({
        reviewId: review.id,
        agentId,
        rating: 1,
        reviewStatus: 'VISIBLE',
        reports: 2,
        reasons: expect.arrayContaining(['恶意差评', '与事实不符']),
      }),
    ]);
    expect(
      (await c.user.agent.get(`/api/v1/agents/${agentId}/reviews`).expect(200)).body.items.map(
        (x: { id: string }) => x.id,
      ),
    ).toContain(review.id);
    const hide = await s.admin
      .post(`/api/v1/admin/reviews/${review.id}/hide`)
      .send({ reason: '确认为恶意差评' });
    expect(hide.status, JSON.stringify(hide.body)).toBe(200);
    expect(hide.body).toEqual({ reviewId: review.id, status: 'HIDDEN', changed: true });
    expect(
      (
        await s.admin
          .post(`/api/v1/admin/reviews/${review.id}/hide`)
          .send({ reason: '确认为恶意差评' })
      ).body.changed,
    ).toBe(false);
    expect((await db().agentReview.findUniqueOrThrow({ where: { id: review.id } })).status).toBe(
      'HIDDEN',
    );
    expect(
      await db().auditLog.count({ where: { action: 'review.hide', resourceId: review.id } }),
    ).toBe(1);
    // 隐藏/恢复各投递一次评分重算（CR A-02：断言实际投递，评分统计口径由 16 的 rating-rollup 测试覆盖）
    expect(rollups.mock.calls.filter((x) => x[0] === 'rollup')).toHaveLength(1);
    const publicIds = async () =>
      (await c.user.agent.get(`/api/v1/agents/${agentId}/reviews`).expect(200)).body.items.map(
        (x: { id: string }) => x.id,
      );
    expect(await publicIds()).not.toContain(review.id);
    await s.admin
      .post(`/api/v1/admin/reviews/${review.id}/restore`)
      .send({ reason: '复核后恢复显示' })
      .expect(200);
    expect((await db().agentReview.findUniqueOrThrow({ where: { id: review.id } })).status).toBe(
      'VISIBLE',
    );
    expect(await publicIds()).toContain(review.id);
    expect(rollups.mock.calls.filter((x) => x[0] === 'rollup')).toHaveLength(2);
    rollups.mockRestore();
    expect(
      (await s.admin.post(`/api/v1/admin/reviews/${randomUUID()}/hide`).send({ reason: REASON }))
        .status,
    ).toBe(404);
  });
});

describe('18 REQ-008 告警与审计', () => {
  it('构造各类异常后告警列表出现对应条目；标记已处理后默认隐藏，再次发生时重新出现', async () => {
    const agentId = await publish(c, 10, { name: '告警服务' });
    const failed = await orderAgent(c, agentId, 50);
    await finish(c, failed.runId, 'fail');
    const unknown = await orderAgent(c, agentId, 50);
    await makeUnknown(app, unknown.runId, { statusCode: 401 });
    const outbox = await db().outboxEvent.create({
      data: {
        topic: 'agent-dispatch',
        payload: {},
        dedupKey: `x-${randomUUID()}`,
        status: 'FAILED',
        attempts: 10,
        lastError: 'queue down',
      },
    });
    const [offline] = await insertPublished(db(), c.devId, 1, {
      offline: true,
      name: () => '离线服务',
    });
    await db().reconcileAlert.create({
      data: {
        kind: 'SETTLEMENT_AMOUNT',
        businessKey: 'SETTLEMENT_AMOUNT:h1',
        detail: { jobId: null },
      },
    });

    const alerts = (await s.operator.agent.get('/api/v1/admin/alerts').expect(200)).body as {
      kind: string;
      key: string;
      count: number;
      acked: unknown;
    }[];
    const keys = alerts.map((a) => `${a.kind}:${a.key}`);
    expect(keys).toEqual(
      expect.arrayContaining([
        'RUN_FAILED:NODE_FAILED',
        `UNKNOWN_OUTCOME:${unknown.runId}`,
        `OUTBOX_FAILED:${outbox.id}`,
        `CREDENTIAL_REJECTED:${agentId}`,
        `AGENT_OFFLINE:${offline}`,
        'RECONCILE_DIFF:SETTLEMENT_AMOUNT:h1',
      ]),
    );
    expect(alerts.find((a) => a.kind === 'RUN_FAILED')!.count).toBe(1);
    const only = (await s.operator.agent.get('/api/v1/admin/alerts?kind=AGENT_OFFLINE').expect(200))
      .body;
    expect(only.map((a: { key: string }) => a.key)).toEqual([offline]);

    const ack = await s.operator
      .post('/api/v1/admin/alerts/ack')
      .send({ kind: 'RUN_FAILED', key: 'NODE_FAILED', reason: '已排查服务方故障' });
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    const after = (await s.operator.agent.get('/api/v1/admin/alerts?kind=RUN_FAILED').expect(200))
      .body;
    expect(after).toEqual([]);
    const withAcked = (
      await s.operator.agent
        .get('/api/v1/admin/alerts?kind=RUN_FAILED&includeAcked=true')
        .expect(200)
    ).body;
    expect(withAcked[0].acked).toMatchObject({ by: s.operator.userId, reason: '已排查服务方故障' });
    expect(
      await db().auditLog.count({
        where: { action: 'alert.ack', resourceId: 'RUN_FAILED:NODE_FAILED' },
      }),
    ).toBe(1);
    // 确认之后又有新的失败：重新显示
    await new Promise((r) => setTimeout(r, 20));
    const again = await orderAgent(c, agentId, 50);
    await finish(c, again.runId, 'fail');
    const back = (await s.operator.agent.get('/api/v1/admin/alerts?kind=RUN_FAILED').expect(200))
      .body;
    expect(back).toEqual([expect.objectContaining({ key: 'NODE_FAILED', count: 2, acked: null })]);
  });

  it('CR I-06：includeAcked=false 按字符串解析；since 限定时间窗；超过单批上限的已确认告警不遮蔽未处理的', async () => {
    const mk = (i: number, at: Date) =>
      db().outboxEvent.create({
        data: {
          topic: 'agent-dispatch',
          payload: {},
          dedupKey: `i06-${i}-${randomUUID()}`,
          status: 'FAILED',
          attempts: 10,
          nextAttemptAt: at,
        },
      });
    // 最老的一条未确认；较新的 100 条全部确认
    const oldest = await mk(0, new Date(Date.now() - 3_600_000));
    const acked = [];
    for (let i = 1; i <= 100; i++) acked.push(await mk(i, new Date(Date.now() - 60_000 + i)));
    await db().alertAck.createMany({
      data: acked.map((o) => ({
        kind: 'OUTBOX_FAILED',
        key: o.id,
        reason: '已处理',
        actorId: s.admin.userId,
      })),
    });
    const get = async (q: string) =>
      (await s.operator.agent.get(`/api/v1/admin/alerts?${q}`).expect(200)).body as {
        key: string;
        acked: unknown;
      }[];
    expect((await get('kind=OUTBOX_FAILED')).map((a) => a.key)).toEqual([oldest.id]);
    expect((await get('kind=OUTBOX_FAILED&includeAcked=false')).map((a) => a.key)).toEqual([
      oldest.id,
    ]);
    expect(await get('kind=OUTBOX_FAILED&includeAcked=true')).toHaveLength(100);
    expect((await s.operator.agent.get('/api/v1/admin/alerts?includeAcked=yes')).status).toBe(400);

    // since：执行失败按时间窗
    const agentId = await publish(c, 10);
    const failed = await orderAgent(c, agentId, 50);
    await finish(c, failed.runId, 'fail');
    await db().run.update({
      where: { id: failed.runId },
      data: { finishedAt: new Date(Date.now() - 3 * 86_400_000) },
    });
    expect(await get('kind=RUN_FAILED')).toHaveLength(1);
    const since = new Date(Date.now() - 86_400_000).toISOString();
    expect(await get(`kind=RUN_FAILED&since=${encodeURIComponent(since)}`)).toHaveLength(0);

    // 第二批 CR I-02：until 限定终点（与工作台卡片范围一致）
    const daysAgo = (d: number) =>
      encodeURIComponent(new Date(Date.now() - d * 86_400_000).toISOString());
    expect(await get(`kind=RUN_FAILED&since=${daysAgo(4)}&until=${daysAgo(2)}`)).toHaveLength(1);
    expect(await get(`kind=RUN_FAILED&since=${daysAgo(4)}&until=${daysAgo(3.5)}`)).toHaveLength(0);
    // 当前状态类不受终点影响
    expect((await get(`kind=OUTBOX_FAILED&until=${daysAgo(30)}`)).map((a) => a.key)).toEqual([
      oldest.id,
    ]);

    // 第二批定口径：since 只作用于有时间窗的类别；当前状态类（投递失败等）不受影响，问题未解除就一直显示
    const future = new Date(Date.now() + 86_400_000).toISOString();
    expect(
      (await get(`kind=OUTBOX_FAILED&since=${encodeURIComponent(future)}`)).map((a) => a.key),
    ).toEqual([oldest.id]);
  });

  it('审计查询：按操作者、动作前缀、资源筛选，游标分页', async () => {
    for (const r of ['第一次停用原因', '第二次停用原因']) {
      await s.admin
        .post(`/api/v1/admin/users/${c.user.userId}/disable`)
        .send({ reason: r })
        .expect(204);
      await s.admin
        .post(`/api/v1/admin/users/${c.user.userId}/enable`)
        .send({ reason: r })
        .expect(204);
    }
    const q = (p: string) => s.admin.agent.get(`/api/v1/admin/audit-logs?${p}`).expect(200);
    const all = (await q(`actorId=${s.admin.userId}&action=admin.user.&limit=3`)).body;
    expect(all.items.map((e: { action: string }) => e.action)).toEqual([
      'admin.user.enable',
      'admin.user.disable',
      'admin.user.enable',
    ]);
    expect(all.items[0]).toMatchObject({
      actorEmail: expect.stringContaining('@example.com'),
      resourceType: 'user',
      resourceId: c.user.userId,
    });
    const next = (
      await q(`actorId=${s.admin.userId}&action=admin.user.&limit=3&cursor=${all.nextCursor}`)
    ).body;
    expect([next.items.map((e: { action: string }) => e.action), next.nextCursor]).toEqual([
      ['admin.user.disable'],
      null,
    ]);
    const domain = (await q(`resourceType=user&resourceId=${c.user.userId}&action=user.disable`))
      .body;
    expect(domain.items).toHaveLength(2);
  });
});

describe('18 REQ-005 健康总览', () => {
  it('离线服务出现在 OFFLINE 筛选中；含错误率、未知结果率与当前占用', async () => {
    const [off] = await insertPublished(db(), c.devId, 1, { offline: true, name: () => '离线' });
    const on = await publish(c, 10, { name: '在线' });
    const { runId } = await orderAgent(c, on, 50);
    await makeUnknown(app, runId);
    const offline = (await s.operator.agent.get('/api/v1/admin/health?status=OFFLINE').expect(200))
      .body;
    expect(offline.map((r: { agentId: string }) => r.agentId)).toEqual([off]);
    const all = (await s.operator.agent.get('/api/v1/admin/health').expect(200)).body;
    expect(all[0]).toMatchObject({ agentId: off, status: 'OFFLINE' });
    expect(all.find((r: { agentId: string }) => r.agentId === on)).toMatchObject({
      status: 'UNKNOWN',
      samples: 1,
      unknownRate: 1,
      errorRate: 0,
      activeLeases: 0,
    });
    expect((await s.operator.agent.get('/api/v1/admin/health?status=BAD')).status).toBe(400);
  });
});
