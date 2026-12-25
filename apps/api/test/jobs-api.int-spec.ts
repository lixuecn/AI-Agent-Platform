import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attachmentUrlKey, signedAttachmentUrl } from '@agent-studio/agent-runtime';
import { IDEMPOTENCY_HEADER } from '@agent-studio/contracts';
import { pricing } from '@agent-studio/database';
import { type Client, createTestApp, prismaOf, registerUser, resetState } from './helpers.js';
import { insertPublished } from './market-fixtures.js';
import { seedCapabilities } from './registry-helpers.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let user: Client;
let devId: string;
let n = 0;
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
  await pricing.ensureDefaultFeeRule(prismaOf(app));
  n += 1;
  user = await registerUser(app, `jobs-${n}-${Date.now()}@example.com`);
  // 服务方：直接写库（不经注册接口，避免注册限流）
  const dev = await prismaOf(app).user.create({
    data: {
      email: `dev-${n}-${Date.now()}@example.com`,
      passwordHash: 'x',
      nickname: 'dev',
      roles: ['USER', 'DEVELOPER'],
      developerProfile: {
        create: {
          displayName: `服务方 ${n}`,
          displayNameKey: `服务方 ${n}-${Date.now()}`,
          contactEmail: 'dev@example.com',
          serviceIntro: '测试',
          status: 'APPROVED',
        },
      },
    },
  });
  devId = dev.id;
});

const db = () => prismaOf(app);
/** 价格 100 的文案服务（含 10% 平台费合计 110）。 */
const agent = async (credits = 100) =>
  (await insertPublished(db(), devId, 1, { credits, name: () => `文案服务 ${credits}` }))[0]!;

const quoteBody = (agentId: string, over: Record<string, unknown> = {}) => ({
  title: '写一段文案',
  description: '为新品写一段文案',
  mode: 'agent',
  agentId,
  input: { prompt: '新品咖啡' },
  budgetCredits: 200,
  ...over,
});

async function quote(c: Client, body: Record<string, unknown>) {
  return c.post('/api/v1/jobs/quote').send(body);
}

async function createJob(
  c: Client,
  q: { quoteId: string; dataRecipients: { agentId: string }[] },
  key: string,
  budget = 200,
) {
  return c
    .post('/api/v1/jobs')
    .set(IDEMPOTENCY_HEADER, key)
    .send({
      quoteId: q.quoteId,
      budgetCredits: budget,
      confirmedDataRecipients: q.dataRecipients.map((r) => r.agentId),
    });
}

async function quoteAndCreate(c: Client, agentId: string, key: string, budget = 200) {
  const q = await quote(c, quoteBody(agentId, { budgetCredits: budget }));
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const r = await createJob(c, q.body, key, budget);
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body as { jobId: string; runId: string };
}

const balance = (userId: string) =>
  db().creditAccount.findUniqueOrThrow({
    where: { userId },
    select: { available: true, held: true },
  });

describe('13 REQ-001 报价', () => {
  it('指定服务：报价金额 = 11 报价计算；不冻结、不创建任务；返回数据接收方与字段', async () => {
    const id = await agent(100);
    const res = await quote(user, quoteBody(id));
    expect(res.status).toBe(200);
    const version = await db().agent.findUniqueOrThrow({ where: { id } });
    const expected = await pricing.quote(db(), [{ agentVersionId: version.currentVersionId! }]);
    expect(res.body).toMatchObject({
      serviceCredits: expected.subtotal,
      platformFeeCredits: expected.platformFee,
      quotedTotalCredits: expected.total,
      requiresConfirmation: true,
      assignments: [{ agentId: id, serviceCredits: 100, version: 1 }],
      dataRecipients: [
        { agentId: id, fields: ['prompt'], dataPolicy: 'task-input-only', attachments: [] },
      ],
    });
    expect(expected.total).toBe(110);
    expect(new Date(res.body.expiresAt).getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(await balance(user.userId)).toEqual({ available: 1000, held: 0 });
    expect(await db().job.count()).toBe(0);
    expect(await db().creditHold.count()).toBe(0);
  });

  it('输入不符合 inputSchema → 422 INPUT_INVALID；服务不可执行 → 422 AGENT_NOT_EXECUTABLE（含原因码）', async () => {
    const id = await agent();
    const bad = await quote(user, quoteBody(id, { input: { prompt: 123 } }));
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('INPUT_INVALID');
    await db().agent.update({ where: { id }, data: { status: 'PAUSED' } });
    const paused = await quote(user, quoteBody(id));
    expect(paused.status).toBe(422);
    expect(paused.body.code).toBe('AGENT_NOT_EXECUTABLE');
    expect(paused.body.details[0].message).toMatch(/^PAUSED/);
    expect(await db().quote.count()).toBe(0);
  });

  it('总额超出预算或可用积分 → 422 BUDGET_TOO_LOW 并给出差额', async () => {
    const id = await agent(100);
    const low = await quote(user, quoteBody(id, { budgetCredits: 100 }));
    expect(low.status).toBe(422);
    expect(low.body).toMatchObject({ code: 'BUDGET_TOO_LOW' });
    expect(low.body.details[0].message).toContain('超出预算 10 积分');
    const rich = await agent(5000);
    const poor = await quote(user, quoteBody(rich, { budgetCredits: 9000 }));
    expect(poor.status).toBe(422);
    expect(poor.body.details[0]).toMatchObject({ path: 'availableCredits' });
  });

  it('自动匹配：选第一名并返回其余候选；无候选 → 422 NO_MATCHING_AGENT 与过滤统计，不生成报价', async () => {
    const cheap = await agent(50);
    await agent(100);
    const res = await quote(user, {
      ...quoteBody(cheap),
      mode: 'auto',
      agentId: undefined,
      requiredCapabilities: ['text.copywrite'],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignments).toHaveLength(1);
    expect(res.body.alternatives).toHaveLength(1);
    const none = await quote(user, {
      ...quoteBody(cheap),
      mode: 'auto',
      agentId: undefined,
      requiredCapabilities: ['text.copywrite'],
      budgetCredits: 10,
    });
    expect(none.status).toBe(422);
    expect(none.body.code).toBe('NO_MATCHING_AGENT');
    expect(none.body.details.map((d: { path: string }) => d.path)).toContain(
      'filtered.OVER_BUDGET',
    );
    expect(await db().quote.count()).toBe(1);
  });
});

describe('13 REQ-002 确认与受理', () => {
  it('缺少幂等键 → 400；受理在一个事务内创建任务、Run、冻结、节点、外发确认、事件与 Outbox', async () => {
    const id = await agent(100);
    const q = (await quote(user, quoteBody(id))).body;
    const missing = await user
      .post('/api/v1/jobs')
      .send({ quoteId: q.quoteId, budgetCredits: 200, confirmedDataRecipients: [id] });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const res = await createJob(user, q, 'key-00000001');
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'QUEUED', heldCredits: 200 });
    expect(res.body.eventsUrl).toBe(`/api/v1/runs/${res.body.runId}/events`);
    const job = await db().job.findUniqueOrThrow({ where: { id: res.body.jobId } });
    expect(job).toMatchObject({
      status: 'QUEUED',
      currentRunId: res.body.runId,
      budgetCredits: 200,
    });
    const run = await db().run.findUniqueOrThrow({
      where: { id: res.body.runId },
      include: { hold: true, nodeRuns: true, assignments: true, consent: true },
    });
    expect(run.status).toBe('QUEUED');
    expect(run.hold).toMatchObject({
      amount: 200,
      status: 'HELD',
      jobId: job.id,
      quoteId: q.quoteId,
    });
    expect(run.hold.runId).toBe(run.id);
    expect(run.nodeRuns.map((x) => x.status)).toEqual(['READY']);
    expect(run.assignments.map((x) => x.status)).toEqual(['ACCEPTED']);
    expect(run.consent?.recipients).toMatchObject([{ agentId: id, fields: ['prompt'] }]);
    expect(await balance(user.userId)).toEqual({ available: 800, held: 200 });
    expect((await db().quote.findUniqueOrThrow({ where: { id: q.quoteId } })).status).toBe('USED');
    const outbox = await db().outboxEvent.findMany();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ topic: 'agent-dispatch', status: 'PENDING' });
    // 载荷只含 ID，不含输入正文与凭据
    expect(outbox[0]!.payload).toEqual({ kind: 'dispatch', nodeRunId: run.nodeRuns[0]!.id });
    const events = await db().runEvent.findMany({
      where: { runId: run.id },
      orderBy: { seq: 'asc' },
    });
    expect(events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'job.queued'],
      [2, 'assignment.accepted'],
      [3, 'node.ready'],
      [4, 'credit.updated'],
    ]);
  });

  it('幂等：同键同请求返回首次响应；同键不同请求 409；并发 10 个同键请求只产生 1 个任务和 1 份冻结', async () => {
    const id = await agent(100);
    const q = (await quote(user, quoteBody(id))).body;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => createJob(user, q, 'same-key-0001')),
    );
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(202));
    expect(new Set(results.map((r) => r.body.jobId)).size).toBe(1);
    expect(await db().job.count()).toBe(1);
    expect(await db().creditHold.count()).toBe(1);
    const again = await createJob(user, q, 'same-key-0001');
    expect(again.body).toEqual(results[0]!.body);
    const diff = await createJob(user, q, 'same-key-0001', 300);
    expect(diff.status).toBe(409);
    expect(diff.body.code).toBe('IDEMPOTENCY_CONFLICT');
    // 已使用的报价换新键也不能再次受理
    const reuse = await createJob(user, q, 'other-key-001');
    expect(reuse.status).toBe(409);
    expect(await balance(user.userId)).toEqual({ available: 800, held: 200 });
  });

  it('报价过期 410；接收方不一致 422；平台费规则变化 409 QUOTE_STALE；余额不足 402；失败不留任何记录', async () => {
    const id = await agent(100);
    const q1 = (await quote(user, quoteBody(id))).body;
    await db().quote.update({
      where: { id: q1.quoteId },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect((await createJob(user, q1, 'k-expired-1')).status).toBe(410);

    const q2 = (await quote(user, quoteBody(id))).body;
    const mismatch = await user
      .post('/api/v1/jobs')
      .set(IDEMPOTENCY_HEADER, 'k-consent-01')
      .send({ quoteId: q2.quoteId, budgetCredits: 200, confirmedDataRecipients: [devId] });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.code).toBe('DATA_CONSENT_MISMATCH');

    const big = await createJob(user, q2, 'k-poor-0001', 5000);
    expect(big.status).toBe(402);

    await pricing.createFeeRule(db(), { rateBps: 2000 });
    const staleRes = await createJob(user, q2, 'k-stale-001');
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe('QUOTE_STALE');

    expect(await db().job.count()).toBe(0);
    expect(await db().run.count()).toBe(0);
    expect(await db().creditHold.count()).toBe(0);
    expect(await db().outboxEvent.count()).toBe(0);
    expect(await db().idempotencyRecord.count()).toBe(0);
    expect(await balance(user.userId)).toEqual({ available: 1000, held: 0 });
  });

  it('服务价格版本变化（发布新价格）→ 409 QUOTE_STALE，不隐式替换', async () => {
    const id = await agent(100);
    const q = (await quote(user, quoteBody(id))).body;
    const a = await db().agent.findUniqueOrThrow({ where: { id } });
    const price = await pricing.createPriceVersion(db(), {
      agentId: id,
      version: 99,
      mode: 'FIXED',
      credits: 120,
    });
    await db().$executeRaw`ALTER TABLE agent_versions DISABLE TRIGGER USER`;
    try {
      await db().agentVersion.update({
        where: { id: a.currentVersionId! },
        data: { priceVersionId: price.id, priceCredits: 120 },
      });
    } finally {
      await db().$executeRaw`ALTER TABLE agent_versions ENABLE TRIGGER USER`;
    }
    const res = await createJob(user, q, 'k-price-001');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('QUOTE_STALE');
  });
});

describe('13 REQ-012 配额', () => {
  it('第 6 个进行中的任务被拒绝（429）', async () => {
    const id = await agent(0);
    for (let i = 0; i < 5; i += 1) await quoteAndCreate(user, id, `quota-key-${i}`, 10);
    const q = (await quote(user, quoteBody(id, { budgetCredits: 10 }))).body;
    const res = await createJob(user, q, 'quota-key-6', 10);
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('QUOTA_EXCEEDED');
  });

  it('结果待核对的任务显示“结果待核对”且不计入进行中配额（CR 第 3 轮 N-05）', async () => {
    const id = await agent(0);
    const made = [];
    for (let i = 0; i < 5; i += 1) made.push(await quoteAndCreate(user, id, `quota-unk-${i}`, 10));
    // 其中一个进入结果待核对（Job 仍为执行中，当前 Run 为 UNKNOWN_OUTCOME）
    const u = made[0]!;
    await db().run.update({ where: { id: u.runId }, data: { status: 'RUNNING' } });
    await db().job.update({ where: { id: u.jobId }, data: { status: 'RUNNING' } });
    await db().run.update({ where: { id: u.runId }, data: { status: 'UNKNOWN_OUTCOME' } });
    const list = await user.agent.get('/api/v1/jobs?limit=10');
    const item = list.body.items.find((j: { id: string }) => j.id === u.jobId);
    expect(item).toMatchObject({ status: 'RUNNING', currentRunStatus: 'UNKNOWN_OUTCOME' });
    const detail = await user.agent.get(`/api/v1/jobs/${u.jobId}`);
    expect(detail.body.currentRunStatus).toBe('UNKNOWN_OUTCOME');
    const q = (await quote(user, quoteBody(id, { budgetCredits: 10 }))).body;
    const res = await createJob(user, q, 'quota-unk-6', 10);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  });
});

describe('13 REQ-009 取消', () => {
  it('排队中取消 → CANCELLED 并释放冻结；再次取消 409；执行中取消 → CANCEL_REQUESTED', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'cancel-key-01');
    const res = await user.post(`/api/v1/runs/${a.runId}/cancel`).send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
    expect(await balance(user.userId)).toEqual({ available: 1000, held: 0 });
    expect((await db().job.findUniqueOrThrow({ where: { id: a.jobId } })).status).toBe('CANCELLED');
    expect((await user.post(`/api/v1/runs/${a.runId}/cancel`).send({})).status).toBe(409);

    const b = await quoteAndCreate(user, id, 'cancel-key-02');
    await db().run.update({ where: { id: b.runId }, data: { status: 'RUNNING' } });
    const req2 = await user.post(`/api/v1/runs/${b.runId}/cancel`).send({});
    expect(req2.body.status).toBe('CANCEL_REQUESTED');
    // 冻结保持，等待 Worker 收尾
    expect(await balance(user.userId)).toEqual({ available: 800, held: 200 });
  });

  it('他人的 Run 取消与查询返回 404', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'other-key-01');
    const other = await registerUser(app, `other-${Date.now()}@example.com`);
    expect((await other.post(`/api/v1/runs/${a.runId}/cancel`).send({})).status).toBe(404);
    expect((await other.agent.get(`/api/v1/runs/${a.runId}`)).status).toBe(404);
    expect((await other.agent.get(`/api/v1/jobs/${a.jobId}`)).status).toBe(404);
    expect((await other.agent.get('/api/v1/jobs')).body.items).toEqual([]);
  });
});

describe('13 REQ-013 重新执行', () => {
  it('失败的任务重新报价并受理：任务下 2 个 Run，第一个不变；待验收的任务 409', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'retry-key-01');
    await user.post(`/api/v1/runs/${a.runId}/cancel`).send({});
    const first = await db().run.findUniqueOrThrow({ where: { id: a.runId } });

    const rq = await user
      .post(`/api/v1/jobs/${a.jobId}/retry`)
      .set('Idempotency-Key', `retry-q-${Date.now()}-1`)
      .send({});
    expect(rq.status, JSON.stringify(rq.body)).toBe(200);
    const r = await createJob(user, rq.body, 'retry-key-02');
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body.jobId).toBe(a.jobId);
    const runsOf = await db().run.findMany({
      where: { jobId: a.jobId },
      orderBy: { runNo: 'asc' },
    });
    expect(runsOf.map((x) => [x.runNo, x.status])).toEqual([
      [1, 'CANCELLED'],
      [2, 'QUEUED'],
    ]);
    expect(runsOf[0]).toEqual(first);
    const job = await db().job.findUniqueOrThrow({ where: { id: a.jobId } });
    expect(job).toMatchObject({ status: 'QUEUED', currentRunId: r.body.runId });

    await db().run.update({ where: { id: r.body.runId }, data: { status: 'RUNNING' } });
    await db().run.update({ where: { id: r.body.runId }, data: { status: 'SUCCEEDED' } });
    await db().job.update({ where: { id: a.jobId }, data: { status: 'RUNNING' } });
    await db().job.update({ where: { id: a.jobId }, data: { status: 'REVIEWING' } });
    const no = await user
      .post(`/api/v1/jobs/${a.jobId}/retry`)
      .set('Idempotency-Key', `retry-q-${Date.now()}-2`)
      .send({});
    expect(no.status).toBe(409);
    expect(no.body.code).toBe('INVALID_STATE');
    // 待验收：冻结仍在，没有退回任何积分（CR：不再同时显示全额冻结与全额退回）
    const view = await user.agent.get(`/api/v1/runs/${r.body.runId}`);
    expect(view.status).toBe(200);
    expect(view.body.cost).toMatchObject({
      held: 200,
      holdStatus: 'HELD',
      settled: 0,
      released: 0,
    });
  });

  it('重新执行报价带幂等键：同键重放返回同一报价、不重复创建；缺少键 400；同键不同请求冲突（CR 第 2 轮 S-01）', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'retry-key-21');
    await user.post(`/api/v1/runs/${a.runId}/cancel`).send({});
    const url = `/api/v1/jobs/${a.jobId}/retry`;
    const missing = await user.post(url).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const before = await db().quote.count();
    const r1 = await user.post(url).set('Idempotency-Key', 'retry-same-1').send({});
    const r2 = await user.post(url).set('Idempotency-Key', 'retry-same-1').send({});
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.body.quoteId).toBe(r1.body.quoteId);
    expect(await db().quote.count()).toBe(before + 1);
    const other = await user
      .post(url)
      .set('Idempotency-Key', 'retry-same-1')
      .send({ budgetCredits: 150 });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('重新执行报价并发同键只生成一份；失败不留记录；受理后同键重放仍返回首次报价（CR 第 3 轮 N-04）', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'retry-key-31');
    const url = `/api/v1/jobs/${a.jobId}/retry`;
    // 任务仍在排队，不可重新执行：失败的请求不留任何幂等记录（不会卡住同键）
    const early = await user.post(url).set('Idempotency-Key', 'retry-crash-1').send({});
    expect(early.status).toBe(409);
    expect(
      await db().idempotencyRecord.count({ where: { scope: 'jobs.retry', key: 'retry-crash-1' } }),
    ).toBe(0);
    await user.post(`/api/v1/runs/${a.runId}/cancel`).send({});
    const before = await db().quote.count();
    const [r1, r2, r3] = await Promise.all(
      [1, 2, 3].map(() => user.post(url).set('Idempotency-Key', 'retry-crash-1').send({})),
    );
    for (const r of [r1, r2, r3]) expect(r!.status, JSON.stringify(r!.body)).toBe(200);
    expect(new Set([r1!.body.quoteId, r2!.body.quoteId, r3!.body.quoteId]).size).toBe(1);
    expect(await db().quote.count()).toBe(before + 1);
    // 受理之后任务不再可重新执行，但同键重放仍返回首次的报价
    const accepted = await createJob(user, r1!.body, 'retry-key-32');
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    const replay = await user.post(url).set('Idempotency-Key', 'retry-crash-1').send({});
    expect(replay.status).toBe(200);
    expect(replay.body.quoteId).toBe(r1!.body.quoteId);
  });

  it('旧版本遗留的“处理中”幂等记录不会卡住同键，也不会被当作成功报价返回（CR 第 4 轮 R4-04）', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'retry-key-41');
    await user.post(`/api/v1/runs/${a.runId}/cancel`).send({});
    const owner = await db().job.findUniqueOrThrow({ where: { id: a.jobId } });
    const url = `/api/v1/jobs/${a.jobId}/retry`;
    const first = await user.post(url).set('Idempotency-Key', 'retry-legacy-0').send({});
    expect(first.status).toBe(200);
    // 模拟升级前留下的处理中记录（responseStatus = 0、响应为空）
    await db().idempotencyRecord.update({
      where: {
        userId_scope_key: { userId: owner.ownerId, scope: 'jobs.retry', key: 'retry-legacy-0' },
      },
      data: { responseStatus: 0, responseBody: {} },
    });
    const again = await user.post(url).set('Idempotency-Key', 'retry-legacy-0').send({});
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.quoteId).toMatch(/^[0-9a-f-]{36}$/);
    const rec = await db().idempotencyRecord.findUniqueOrThrow({
      where: {
        userId_scope_key: { userId: owner.ownerId, scope: 'jobs.retry', key: 'retry-legacy-0' },
      },
    });
    expect(rec.responseStatus).toBe(200);
  });

  it('公开报价接口不接受 retryOfJobId；重新执行报价的输入与原任务不一致时拒绝受理（CR）', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'retry-key-11');
    await user.post(`/api/v1/runs/${a.runId}/cancel`).send({});
    // 带 retryOfJobId 的公开报价只当作新任务：受理后另建任务，原任务不受影响
    const q = await quote(
      user,
      quoteBody(id, { input: { prompt: '敏感内容' }, retryOfJobId: a.jobId }),
    );
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(
      (await db().quote.findUniqueOrThrow({ where: { id: q.body.quoteId } })).jobId,
    ).toBeNull();
    const fresh = await createJob(user, q.body, 'retry-key-12');
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(202);
    expect(fresh.body.jobId).not.toBe(a.jobId);
    expect((await db().job.findUniqueOrThrow({ where: { id: a.jobId } })).status).toBe('CANCELLED');

    // 服务端重新执行报价之后原任务输入发生变化：受理被拒绝（Worker 发送的是原任务输入）
    const rq = await user
      .post(`/api/v1/jobs/${a.jobId}/retry`)
      .set('Idempotency-Key', `retry-q-${Date.now()}-3`)
      .send({});
    expect(rq.status, JSON.stringify(rq.body)).toBe(200);
    await db().job.update({ where: { id: a.jobId }, data: { input: { prompt: '被替换的输入' } } });
    const r = await createJob(user, rq.body, 'retry-key-13');
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.code).toBe('QUOTE_STALE');
    expect(await db().run.count({ where: { jobId: a.jobId } })).toBe(1);
  });
});

describe('13 REQ-003 附件', () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );

  it('白名单与魔数校验；他人附件用于报价 400；签名地址只对已受理附件有效且过期失效', async () => {
    const up = await user.post('/api/v1/attachments').attach('file', PNG, 'a.png');
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    expect(up.body).toMatchObject({
      filename: 'a.png',
      contentType: 'image/png',
      size: PNG.length,
    });
    const fake = await user
      .post('/api/v1/attachments')
      .attach('file', Buffer.from('hello'), 'x.png');
    expect(fake.status).toBe(400);
    const exe = await user.post('/api/v1/attachments').attach('file', Buffer.from('MZ'), 'x.exe');
    expect(exe.status).toBe(400);
    const txt = await user.post('/api/v1/attachments').attach('file', Buffer.from('你好'), 'n.txt');
    expect(txt.status).toBe(201);

    const id = await agent(100);
    const other = await registerUser(app, `att-${Date.now()}@example.com`);
    const stolen = await quote(other, quoteBody(id, { attachmentIds: [up.body.id] }));
    expect(stolen.status).toBe(400);

    const key = attachmentUrlKey(MASTER);
    const url = (attId: string, ttl = 60_000, now = Date.now()) =>
      new URL(signedAttachmentUrl(key, 'http://x/api/v1', attId, ttl, now).url);
    const get = (u: URL) => request(app.getHttpServer()).get(`${u.pathname}${u.search}`);
    // 未受理（未确认外发）的附件不能读取
    expect((await get(url(up.body.id))).status).toBe(404);

    const q = await quote(user, quoteBody(id, { attachmentIds: [up.body.id] }));
    expect(q.body.dataRecipients[0].attachments).toEqual([{ id: up.body.id, filename: 'a.png' }]);
    // AT-29 切换到另一家服务后，上一份报价的确认不能授权发送附件。
    const changed = await quote(user, quoteBody(await agent(90), { attachmentIds: [up.body.id] }));
    expect(changed.status).toBe(200);
    const denied = await createJob(
      user,
      { quoteId: changed.body.quoteId, dataRecipients: q.body.dataRecipients },
      'att-key-denied',
    );
    expect(denied.status).toBe(422);
    expect(denied.body.code).toBe('DATA_CONSENT_MISMATCH');
    expect((await get(url(up.body.id))).status).toBe(404);
    expect((await createJob(user, changed.body, 'att-key-0001')).status).toBe(202);
    const ok = await get(url(up.body.id));
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(Buffer.from(ok.body as Buffer).equals(PNG)).toBe(true);
    // 过期、篡改
    expect((await get(url(up.body.id, 60_000, Date.now() - 120_000))).status).toBe(404);
    const tampered = url(up.body.id);
    tampered.searchParams.set('sig', 'x' + tampered.searchParams.get('sig')!.slice(1));
    expect((await get(tampered)).status).toBe(404);
  });
});

describe('13 REQ-014 查询', () => {
  it('列表只含本人任务、支持状态与关键词筛选与游标；详情与 Run 含分配、费用与事件', async () => {
    const id = await agent(100);
    const a = await quoteAndCreate(user, id, 'query-key-01');
    const b = await quoteAndCreate(user, id, 'query-key-02');
    await user.post(`/api/v1/runs/${b.runId}/cancel`).send({});
    const all = await user.agent.get('/api/v1/jobs?limit=1');
    expect(all.status).toBe(200);
    expect(all.body.items.map((j: { id: string }) => j.id)).toEqual([b.jobId]);
    const next = await user.agent.get(`/api/v1/jobs?limit=1&cursor=${all.body.nextCursor}`);
    expect(next.body.items.map((j: { id: string }) => j.id)).toEqual([a.jobId]);
    expect(next.body.nextCursor).toBeNull();
    const cancelled = await user.agent.get('/api/v1/jobs?status=CANCELLED');
    expect(cancelled.body.items.map((j: { id: string }) => j.id)).toEqual([b.jobId]);
    expect((await user.agent.get('/api/v1/jobs?keyword=不存在')).body.items).toEqual([]);
    expect((await user.agent.get('/api/v1/jobs?cursor=bad')).status).toBe(400);

    const detail = await user.agent.get(`/api/v1/jobs/${a.jobId}`);
    expect(detail.body).toMatchObject({
      id: a.jobId,
      status: 'QUEUED',
      quotedTotalCredits: 110,
      canCancel: true,
      canRetry: false,
      agentNames: ['文案服务 100'],
      assignments: [{ agentId: id, status: 'ACCEPTED' }],
      runs: [{ id: a.runId, runNo: 1, status: 'QUEUED' }],
    });
    const run = await user.agent.get(`/api/v1/runs/${a.runId}`);
    expect(run.body).toMatchObject({
      status: 'QUEUED',
      cost: { quotedTotal: 110, held: 200, holdStatus: 'HELD' },
      nodes: [{ nodeKey: 'main', status: 'READY', agentId: id, invocation: null }],
    });
    expect(run.body.events.map((e: { type: string }) => e.type)).toContain('job.queued');
  });
});
