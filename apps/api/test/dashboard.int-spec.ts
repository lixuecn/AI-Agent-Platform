import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueueName } from '@agent-studio/contracts';
import { runs } from '@agent-studio/database';
import { RedisService } from '../src/infra/redis.service.js';
import { type Client, createTestApp, prismaOf, registerUser } from './helpers.js';
import { type Ctx, finish, orderAgent, publish, review, setup } from './acceptance-fixtures.js';
import { developer, withRoles } from './registry-helpers.js';

/** 17 工作台统计（REQ-001 … REQ-003）：每个数字、角色隔离、与明细列表一致。 */
const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let c: Ctx;
let k = 0;
const tag = () => `dash-${Date.now()}-${(k += 1)}`;
beforeEach(async () => {
  c = await setup(app, 'dash');
});
const db = () => prismaOf(app);
const DAY = 86_400_000;

const stats = (who: Client, view: string, q: Record<string, string> = {}) =>
  who.agent.get('/api/v1/dashboard/stats').query({ view, ...q });

/** 让 Run 进入“服务方处理中”（任务停在执行中） */
async function waitingExternal(runId: string) {
  await db().$transaction(async (tx) => {
    const run = (await runs.lockRun(tx, runId))!;
    await runs.transition(tx, 'run', runId, 'RUNNING', { startedAt: new Date() });
    await runs.transition(tx, 'job', run.jobId, 'RUNNING');
    await runs.transition(tx, 'run', runId, 'WAITING_EXTERNAL');
  });
}

/** 在指定 Run 的节点上直接写一条调用（Run、节点由 13 受理创建；一个节点只有一条调用） */
async function invocationOn(
  runId: string,
  agentId: string,
  status: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'PREPARED',
  at = new Date(),
  errorCode: string | null = null,
) {
  const node = await db().nodeRun.findFirstOrThrow({
    where: { runId },
    include: { assignment: true },
  });
  return db().agentInvocation.create({
    data: {
      nodeRunId: node.id,
      agentId,
      agentVersionId: node.assignment.agentVersionId,
      idempotencyKey: randomUUID(),
      inputDigest: 'x',
      status,
      attemptCount: status === 'PREPARED' ? 0 : 1,
      deadline: new Date(at.getTime() + 60_000),
      errorCode,
      createdAt: at,
      finishedAt: status === 'PREPARED' ? null : new Date(at.getTime() + 1000),
    },
  });
}

/** 新下一个任务并写一条调用，之后让 Run 失败收尾（释放冻结，不占活动 Run） */
async function invocation(
  agentId: string,
  status: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'PREPARED',
  at = new Date(),
  errorCode: string | null = null,
) {
  const { runId } = await orderAgent(c, agentId, 200);
  const inv = await invocationOn(runId, agentId, status, at, errorCode);
  await finish(c, runId, 'fail', []);
  return inv;
}

async function artifact(
  runId: string,
  agentId: string,
  ownerId: string,
  o: { clean: boolean; name: string; at: Date },
) {
  const node = await db().nodeRun.findFirstOrThrow({ where: { runId } });
  const inv =
    (await db().agentInvocation.findFirst({ where: { nodeRunId: node.id } })) ??
    (await invocationOn(runId, agentId, 'SUCCEEDED'));
  const invocationId = inv.id;
  const ver = inv;
  return db().artifact.create({
    data: {
      ownerId,
      runId,
      nodeRunId: node.id,
      invocationId,
      ordinal: await db().artifact.count({ where: { invocationId } }),
      sourceAgentVersionId: ver.agentVersionId,
      declaredType: 'text',
      declaredMime: 'text/plain',
      name: o.name,
      sourceUrl: 'https://agent.example.com/a.txt',
      scanStatus: o.clean ? 'CLEAN' : 'PENDING',
      storageKey: o.clean ? `k/${randomUUID()}` : null,
      mimeType: o.clean ? 'text/plain' : null,
      size: o.clean ? 10 : null,
      sha256: o.clean ? 'a'.repeat(64) : null,
      ingestedAt: o.clean ? o.at : null,
      createdAt: o.at,
    },
  });
}

describe('REQ-001 消费者视图', () => {
  it('按状态计数（含等待外部结果）、待验收、积分与最近成果；不含他人；与任务列表一致', async () => {
    const agentId = await publish(c, 100);
    // 排队中
    const queued = await orderAgent(c, agentId, 120);
    // 等待外部结果（执行中的子集）
    const waiting = await orderAgent(c, agentId, 120);
    await waitingExternal(waiting.runId);
    // 对照：普通执行中（不在等待外部结果）
    const running = await orderAgent(c, agentId, 120);
    await db().$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, running.runId))!;
      await runs.transition(tx, 'run', running.runId, 'RUNNING', { startedAt: new Date() });
      await runs.transition(tx, 'job', run.jobId, 'RUNNING');
    });
    // 失败
    const failed = await orderAgent(c, agentId, 120);
    await finish(c, failed.runId, 'fail', []);
    // 已完成（验收结算 110：服务费 100 + 平台费 10）
    const done = await orderAgent(c, agentId, 120);
    await finish(c, done.runId);
    expect((await review(c.user, done.jobId, { decision: 'accept' }, tag())).status).toBe(200);
    // 待验收（范围内）
    const reviewing = await orderAgent(c, agentId, 120);
    await finish(c, reviewing.runId);
    // 待验收但创建于 40 天前：不计入范围内任务数，但计入待验收待办
    const old = await orderAgent(c, agentId, 120);
    await finish(c, old.runId);
    await db().job.update({
      where: { id: old.jobId },
      data: { createdAt: new Date(Date.now() - 40 * DAY) },
    });
    // 他人的任务
    const other = await registerUser(app, `${tag()}@example.com`);
    await orderAgent(c, agentId, 200, other);

    // 成果：两个已入库 + 一个未入库；他人的不算
    await artifact(done.runId, agentId, c.user.userId, {
      clean: true,
      name: '旧成果.txt',
      at: new Date(Date.now() - 60_000),
    });
    await artifact(done.runId, agentId, c.user.userId, {
      clean: true,
      name: '新成果.txt',
      at: new Date(),
    });
    await artifact(done.runId, agentId, c.user.userId, {
      clean: false,
      name: '扫描中.txt',
      at: new Date(),
    });

    const r = await stats(c.user, 'consumer');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.jobs.byBucket).toEqual({
      QUEUED: 1,
      RUNNING: 2,
      WAITING_EXTERNAL: 1,
      REVIEWING: 1,
      COMPLETED: 1,
      FAILED: 1,
      CANCELLED: 0,
      DISPUTED: 0,
    });
    expect(r.body.jobs.total).toBe(6);
    expect(r.body.pendingReview).toBe(2);
    const acct = await db().creditAccount.findUniqueOrThrow({ where: { userId: c.user.userId } });
    expect(r.body.credits).toEqual({ available: acct.available, held: acct.held, settled: 110 });
    expect(acct.held).toBe(5 * 120); // 排队、两个执行中、两个待验收
    expect(r.body.recentArtifacts.map((a: { name: string }) => a.name)).toEqual([
      '新成果.txt',
      '旧成果.txt',
    ]);
    expect(r.body.recentArtifacts[0]).toMatchObject({
      jobId: done.jobId,
      jobTitle: '写一段文案',
      type: 'text',
    });
    expect(queued.jobId).toBeTruthy();

    // 卡片 → 任务列表（同样的范围与筛选）条数一致
    const { from, to } = r.body.range;
    for (const [bucket, query] of [
      ['FAILED', { status: 'FAILED' }],
      ['WAITING_EXTERNAL', { status: 'RUNNING', runStatus: 'WAITING_EXTERNAL' }],
      ['RUNNING', { status: 'RUNNING' }],
      ['QUEUED', { status: 'QUEUED' }],
    ] as const) {
      const list = await c.user.agent.get('/api/v1/jobs').query({ ...query, from, to, limit: 1 });
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      expect(list.body.total, bucket).toBe(r.body.jobs.byBucket[bucket]);
    }
    const pending = await c.user.agent.get('/api/v1/jobs').query({ status: 'REVIEWING', limit: 1 });
    expect(pending.body.total).toBe(r.body.pendingReview);

    // 范围外：昨天一整天。今天的任务与结算都不计入（待验收与成果不受范围限制）
    const y = await stats(c.user, 'consumer', {
      from: new Date(Date.now() - 2 * DAY).toISOString(),
      to: new Date(Date.now() - DAY).toISOString(),
    });
    expect(y.body.credits.settled).toBe(0);
    expect(y.body.jobs.total).toBe(0);
    expect(y.body.pendingReview).toBe(2);
    expect(y.body.recentArtifacts).toHaveLength(2);

    // 用户 B 只看到自己的 1 个排队任务，没有成果
    const rb = await stats(other, 'consumer');
    expect(rb.body.jobs.total).toBe(1);
    expect(rb.body.jobs.byBucket.QUEUED).toBe(1);
    expect(rb.body.recentArtifacts).toEqual([]);
    expect(rb.body.credits.settled).toBe(0);
  });

  it('零样本：全部为 0、没有成果；范围外的结算不计入', async () => {
    const r = await stats(c.user, 'consumer', {
      from: new Date(Date.now() - 2 * DAY).toISOString(),
      to: new Date(Date.now() - DAY).toISOString(),
    });
    expect(r.status).toBe(200);
    expect(r.body.jobs).toEqual({
      total: 0,
      byBucket: {
        QUEUED: 0,
        RUNNING: 0,
        WAITING_EXTERNAL: 0,
        REVIEWING: 0,
        COMPLETED: 0,
        FAILED: 0,
        CANCELLED: 0,
        DISPUTED: 0,
      },
    });
    expect(r.body.pendingReview).toBe(0);
    expect(r.body.credits.settled).toBe(0);
    expect(r.body.recentArtifacts).toEqual([]);
  });

  it('范围两端包含、相差 1 毫秒不包含；与任务列表一致', async () => {
    const agentId = await publish(c, 10);
    const from = new Date(Date.now() - 5 * DAY);
    const to = new Date(Date.now() - 4 * DAY);
    const at = [new Date(from.getTime() - 1), from, to, new Date(to.getTime() + 1)];
    for (const t of at) {
      const { jobId } = await orderAgent(c, agentId, 50);
      await db().job.update({ where: { id: jobId }, data: { createdAt: t } });
    }
    const q = { from: from.toISOString(), to: to.toISOString() };
    const r = await stats(c.user, 'consumer', q);
    expect(r.body.jobs.total).toBe(2);
    expect(r.body.jobs.byBucket.QUEUED).toBe(2);
    const list = await c.user.agent.get('/api/v1/jobs').query({ ...q, status: 'QUEUED' });
    expect(list.body.total).toBe(2);
  });
});

describe('REQ-002 开发者视图', () => {
  it('非开发者 403', async () => {
    const r = await stats(c.user, 'developer');
    expect(r.status).toBe(403);
  });

  it('服务数、健康分布、调用（10 口径）、奖励；与调用记录、奖励流水一致；不含他人', async () => {
    const dev = await developer(app, `${tag()}@example.com`);
    const db0 = db();
    const { insertPublished } = await import('./market-fixtures.js');
    const [a1, a2, a3] = await insertPublished(db0, dev.userId, 3, {
      credits: 100,
      name: (i) => `我的服务 ${i}`,
    });
    await db0.agent.update({ where: { id: a3! }, data: { status: 'PAUSED' } });
    await db0.agentHealthState.upsert({
      where: { agentId: a1! },
      create: { agentId: a1!, status: 'HEALTHY' },
      update: { status: 'HEALTHY' },
    });

    // 调用：成功 4、失败 1、超时 1、结果不明 1；未外发 1 与范围外 1 不计
    for (let i = 0; i < 4; i += 1) await invocation(a1!, 'SUCCEEDED');
    await invocation(a1!, 'FAILED', new Date(), 'AGENT_HTTP_ERROR');
    await invocation(a2!, 'FAILED', new Date(), 'AGENT_TIMEOUT');
    await invocation(a2!, 'UNKNOWN');
    await invocation(a2!, 'PREPARED');
    await invocation(a2!, 'SUCCEEDED', new Date(Date.now() - 40 * DAY));
    // 他人的服务调用
    const otherAgent = await publish(c, 50);
    await invocation(otherAgent, 'SUCCEEDED');
    // 归属按调用的版本判断（与调用记录列表相同，CR G3）：冗余 agent_id 指向他人服务，版本属于本人 → 计入本人
    let odd: string;
    {
      const { runId } = await orderAgent(c, a2!, 200);
      const node = await db0.nodeRun.findFirstOrThrow({
        where: { runId },
        include: { assignment: true },
      });
      ({ id: odd } = await db0.agentInvocation.create({
        data: {
          nodeRunId: node.id,
          agentId: otherAgent,
          agentVersionId: node.assignment.agentVersionId,
          idempotencyKey: randomUUID(),
          inputDigest: 'x',
          status: 'SUCCEEDED',
          attemptCount: 1,
          deadline: new Date(Date.now() + 60_000),
          createdAt: new Date(),
          finishedAt: new Date(Date.now() + 1000),
        },
      }));
      await finish(c, runId, 'fail', []);
    }

    // 奖励：用户验收 a1 的交付 → 发放
    const accepted = await orderAgent(c, a1!, 200);
    await finish(c, accepted.runId);
    expect((await review(c.user, accepted.jobId, { decision: 'accept' }, tag())).status).toBe(200);

    const r = await stats(dev, 'developer');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.agents.total).toBe(3);
    expect(r.body.agents.byStatus).toMatchObject({ PUBLISHED: 2, PAUSED: 1, DRAFT: 0 });
    expect(r.body.health).toEqual({
      published: 2,
      byHealth: { UNKNOWN: 1, HEALTHY: 1, DEGRADED: 0, OFFLINE: 0 },
    });
    expect(r.body.invocations).toMatchObject({
      total: 8,
      succeeded: 5,
      failed: 1,
      timedOut: 1,
      unknown: 1,
      cancelled: 0,
      successRate: { value: 5 / 7, sampleCount: 7, trusted: true },
    });
    expect(r.body.invocations.p50Ms).toBe(1000);

    const { from, to } = r.body.range;
    const list = await dev.agent.get('/api/v1/developer/invocations').query({ from, to, limit: 1 });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.total).toBe(r.body.invocations.total);
    // 明细的 Agent 筛选与返回的 Agent 同样按版本归属（CR G3-1）：异常记录归在本人 a2 下
    const byA2 = await dev.agent
      .get('/api/v1/developer/invocations')
      .query({ from, to, agentId: a2, limit: 100 });
    const oddRow = (byA2.body.items as { id: string; agentId: string }[]).find((i) => i.id === odd);
    expect(oddRow?.agentId).toBe(a2);
    const byOther = await dev.agent
      .get('/api/v1/developer/invocations')
      .query({ from, to, agentId: otherAgent, limit: 100 });
    expect(byOther.body.total).toBe(0);

    const acct = await db0.developerRewardAccount.findUniqueOrThrow({
      where: { developerId: dev.userId },
    });
    expect(r.body.rewards.balance).toBe(Number(acct.balance));
    const ledger = await dev.agent
      .get('/api/v1/developer/rewards')
      .query({ from, to, pageSize: 100 });
    const granted = (ledger.body.items as { type: string; points: number }[])
      .filter((e) => e.type === 'GRANT')
      .reduce((s, e) => s + e.points, 0);
    expect(granted).toBeGreaterThan(0);
    expect(r.body.rewards.granted).toBe(granted);
    // 奖励页的筛选范围合计与卡片一致（CR A3）
    expect(ledger.body.grantedInRange).toBe(r.body.rewards.granted);
  });

  it('样本不足：成功率显示暂无数据（value 有值但 trusted=false），耗时中位数为空', async () => {
    const dev = await developer(app, `${tag()}@example.com`);
    const { insertPublished } = await import('./market-fixtures.js');
    const [a] = await insertPublished(db(), dev.userId, 1, { credits: 10, name: () => '少量调用' });
    await invocation(a!, 'SUCCEEDED');
    const r = await stats(dev, 'developer');
    expect(r.body.invocations.successRate).toEqual({ value: 1, sampleCount: 1, trusted: false });
    expect(r.body.invocations.p50Ms).toBeNull();
  });
});

describe('REQ-003 管理员视图', () => {
  it('普通用户与审核员 403；运维与管理员可看', async () => {
    expect((await stats(c.user, 'admin')).status).toBe(403);
    const reviewer = await withRoles(app, `${tag()}@example.com`, ['USER', 'REVIEWER']);
    expect((await stats(reviewer, 'admin')).status).toBe(403);
    const op = await withRoles(app, `${tag()}@example.com`, ['USER', 'OPERATOR']);
    expect((await stats(op, 'admin')).status).toBe(200);
    const admin = await withRoles(app, `${tag()}@example.com`, ['USER', 'ADMIN']);
    expect((await stats(admin, 'admin')).status).toBe(200);
  });

  it('活动 Run、可用率、失败与未知结果、对账告警、队列积压；构造未知结果后数字增加', async () => {
    const admin = await withRoles(app, `${tag()}@example.com`, ['USER', 'ADMIN']);
    const a = await publish(c, 100);
    const b = await publish(c, 100, { name: '另一个' });
    await db().agentHealthState.upsert({
      where: { agentId: a },
      create: { agentId: a, status: 'HEALTHY' },
      update: { status: 'HEALTHY' },
    });
    const q1 = await orderAgent(c, a, 200); // QUEUED：活动
    const q2 = await orderAgent(c, b, 200);
    await waitingExternal(q2.runId); // 活动
    const q3 = await orderAgent(c, a, 200);
    await finish(c, q3.runId, 'fail', []); // 已结束
    await invocationOn(q1.runId, a, 'FAILED', new Date(), 'AGENT_HTTP_ERROR');
    await invocationOn(q2.runId, b, 'FAILED', new Date(), 'AGENT_TIMEOUT');

    const before = await stats(admin, 'admin');
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.activeRuns).toBe(2);
    expect(before.body.availability).toEqual({ healthy: 1, published: 2, value: 0.5 });
    expect(before.body.outcomes).toEqual({ failed: 2, unknown: 0 });
    expect(before.body.reconcileAlerts).toBe(0);

    await invocationOn(q3.runId, a, 'UNKNOWN');
    await db().reconcileAlert.create({
      data: { kind: 'SETTLEMENT_AMOUNT', businessKey: `x-${randomUUID()}`, detail: {} },
    });
    await db().reconcileAlert.create({
      data: {
        kind: 'SETTLEMENT_AMOUNT',
        businessKey: `old-${randomUUID()}`,
        detail: {},
        createdAt: new Date(Date.now() - 40 * DAY),
      },
    });
    const after = await stats(admin, 'admin');
    expect(after.body.outcomes).toEqual({ failed: 2, unknown: 1 });
    expect(after.body.reconcileAlerts).toBe(1);

    // 队列积压：普通等待与优先级等待混合，最老的按开始等待时间选（CR G2），不按状态或优先级顺序
    const queue = new Queue(QueueName.SETTLEMENT, {
      connection: app.get(RedisService).queueConnection,
    });
    const settlementOf = async () => {
      const res = await stats(admin, 'admin');
      return (res.body.queues as { name: string }[]).find(
        (x) => x.name === QueueName.SETTLEMENT,
      ) as
        | { waiting: number; delayed: number; oldestWaitingAt: string | null; oldestWaitMs: number }
        | undefined;
    };
    try {
      await queue.obliterate({ force: true });
      expect(await settlementOf()).toMatchObject({
        waiting: 0,
        oldestWaitingAt: null,
        oldestWaitMs: null,
      });
      // 先普通、后优先级：最老的是普通任务
      const plain = await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId });
      await new Promise((r) => setTimeout(r, 30));
      await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId }, { priority: 1 });
      let s1 = await settlementOf();
      expect(s1).toMatchObject({ waiting: 2, delayed: 0 });
      expect(s1!.oldestWaitingAt).toBe(new Date(plain.timestamp).toISOString());
      expect(s1!.oldestWaitMs).toBeGreaterThanOrEqual(30);
      // 先优先级、后普通：最老的是优先级任务
      await queue.obliterate({ force: true });
      const prio = await queue.add(
        'reconcile',
        { kind: 'reconcile', jobId: q3.jobId },
        { priority: 5 },
      );
      await new Promise((r) => setTimeout(r, 30));
      await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId });
      await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId }, { delay: 60_000 });
      s1 = await settlementOf();
      expect(s1).toMatchObject({ waiting: 2, delayed: 1 });
      expect(s1!.oldestWaitingAt).toBe(new Date(prio.timestamp).toISOString());

      // 普通等待至少两个：先进先出，最老的是先加入的（CR G2-2）
      await queue.obliterate({ force: true });
      const first = await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId });
      await new Promise((r) => setTimeout(r, 10));
      await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId });
      await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId });
      s1 = await settlementOf();
      expect(s1).toMatchObject({ waiting: 3 });
      expect(s1!.oldestWaitingAt).toBe(new Date(first.timestamp).toISOString());

      // 优先级等待超过 200 个：最早进入的优先级 10，其后 200 个优先级 1，仍选中最早的（CR G2-2）
      await queue.obliterate({ force: true });
      const low = await queue.add(
        'reconcile',
        { kind: 'reconcile', jobId: q3.jobId },
        { priority: 10 },
      );
      await new Promise((r) => setTimeout(r, 10));
      await queue.addBulk(
        Array.from({ length: 200 }, () => ({
          name: 'reconcile',
          data: { kind: 'reconcile', jobId: q3.jobId },
          opts: { priority: 1 },
        })),
      );
      s1 = await settlementOf();
      expect(s1).toMatchObject({ waiting: 201 });
      expect(s1!.oldestWaitingAt).toBe(new Date(low.timestamp).toISOString());

      // 真实的延迟 → 等待：BullMQ 转入等待时把 delay 清零。创建于 5 分钟前、理论到期在 5 分钟后，提前手动转入：
      // 旧公式（创建时间）为 5 分钟，到期时刻退回值为 0，只有读到事件流才得到约 300ms（CR G2-1、A7）
      await queue.obliterate({ force: true });
      const delayed = await queue.add(
        'reconcile',
        { kind: 'reconcile', jobId: q3.jobId },
        { delay: 600_000, timestamp: Date.now() - 300_000 },
      );
      const promotedAt = Date.now();
      await delayed.promote();
      expect((await queue.getJob(delayed.id!))!.delay).toBe(0);
      await new Promise((r) => setTimeout(r, 300));
      s1 = await settlementOf();
      expect(s1).toMatchObject({ waiting: 1, delayed: 0 });
      expect(Date.parse(s1!.oldestWaitingAt!)).toBeGreaterThanOrEqual(promotedAt - 50);
      expect(s1!.oldestWaitMs).toBeGreaterThanOrEqual(250);
      expect(s1!.oldestWaitMs).toBeLessThan(10_000);

      // 失败后立即重试：重新进入等待的时刻是失败时，不是上一次开始处理时（CR G2-1）
      await queue.obliterate({ force: true });
      await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId }, { attempts: 2 });
      // 手动取任务的 Worker 需要独立的阻塞连接（maxRetriesPerRequest 必须为 null）
      const blocking = app
        .get(RedisService)
        .queueConnection.duplicate({ maxRetriesPerRequest: null });
      const worker = new Worker(QueueName.SETTLEMENT, null, {
        connection: blocking,
        autorun: false,
      });
      try {
        const token = randomUUID();
        const active = (await worker.getNextJob(token))!;
        expect(active.processedOn).toBeTruthy();
        await new Promise((r) => setTimeout(r, 300));
        const failedAt = Date.now();
        await active.moveToFailed(new Error('boom'), token);
        expect(await queue.getJobCounts('waiting')).toMatchObject({ waiting: 1 });
        s1 = await settlementOf();
        expect(Date.parse(s1!.oldestWaitingAt!)).toBeGreaterThanOrEqual(failedAt - 50);
        expect(Date.parse(s1!.oldestWaitingAt!)).toBeGreaterThan(active.processedOn! + 200);
      } finally {
        await worker.close();
        blocking.disconnect();
      }

      // 失锁恢复：A 已在等待，B 执行中工作进程失联，恢复时 RPUSH 到消费端；最老的仍是 A（CR G2-4）
      await queue.obliterate({ force: true });
      const blocking2 = app.get(RedisService).queueConnection.duplicate({
        maxRetriesPerRequest: null,
      });
      const crashed = new Worker(QueueName.SETTLEMENT, null, {
        connection: blocking2,
        autorun: false,
      });
      try {
        const b = await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId });
        const token = randomUUID();
        expect((await crashed.getNextJob(token))!.id).toBe(b.id);
        await new Promise((r) => setTimeout(r, 20));
        const a = await queue.add('reconcile', { kind: 'reconcile', jobId: q3.jobId });
        await new Promise((r) => setTimeout(r, 300));
        // 模拟工作进程失联：锁不再续期而过期（直接删除锁键）；第一次检查标记疑似失锁，第二次移回等待
        await app.get(RedisService).queueConnection.del(`${queue.toKey(b.id!)}:lock`);
        const check = (crashed as unknown as { moveStalledJobsToWait: () => Promise<unknown> })
          .moveStalledJobsToWait;
        await check.call(crashed);
        // 失锁检查按 stalledInterval 节流，测试中清掉节流键以立即执行第二次
        await app.get(RedisService).queueConnection.del(queue.toKey('stalled-check'));
        await check.call(crashed);
        const head = await queue.getJobs(['waiting'], 0, 0, true);
        expect(head[0]!.id).toBe(b.id);
        s1 = await settlementOf();
        expect(s1).toMatchObject({ waiting: 2 });
        expect(s1!.oldestWaitingAt).toBe(new Date(a.timestamp).toISOString());
      } finally {
        await crashed.close();
        blocking2.disconnect();
      }

      const withQueue = await stats(admin, 'admin');
      expect(
        (withQueue.body.queues as { name: string }[]).some(
          (x) => x.name === QueueName.SYSTEM_SMOKE,
        ),
      ).toBe(false);
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
});

describe('参数', () => {
  it('视图不正确、开始晚于结束、范围超过一年一律 400；缺省范围为近 30 天', async () => {
    expect((await stats(c.user, 'boss')).status).toBe(400);
    const now = Date.now();
    expect(
      (
        await stats(c.user, 'consumer', {
          from: new Date(now).toISOString(),
          to: new Date(now - DAY).toISOString(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await stats(c.user, 'consumer', {
          from: new Date(now - 400 * DAY).toISOString(),
          to: new Date(now).toISOString(),
        })
      ).status,
    ).toBe(400);
    const r = await stats(c.user, 'consumer');
    const span = Date.parse(r.body.range.to) - Date.parse(r.body.range.from);
    expect(span).toBe(30 * DAY);
    expect(Math.abs(Date.parse(r.body.range.to) - Date.now())).toBeLessThan(60_000);
  });
});
