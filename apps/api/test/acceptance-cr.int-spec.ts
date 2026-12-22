import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IDEMPOTENCY_HEADER } from '@agent-studio/contracts';
import { acceptance } from '@agent-studio/database';
import { MarketplaceService } from '../src/marketplace/marketplace.service.js';
import { AcceptanceService } from '../src/reviews/acceptance.service.js';
import { createTestApp, prismaOf } from './helpers.js';
import {
  balance,
  type Ctx,
  finish,
  orderAgent,
  orderTemplate,
  publish,
  REASON,
  redo,
  review,
  setup,
} from './acceptance-fixtures.js';

/** 16 CR 第 1 轮回归（B-01 … S-02）。 */
const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER, JOB_MAX_REDO: '2' }));
});
afterAll(() => app.close());

let c: Ctx;
let k = 0;
const key = () => `cr-key-${Date.now()}-${(k += 1)}`;
beforeEach(async () => {
  c = await setup(app, 'cr16');
});
const db = () => prismaOf(app);
const http = () => request(app.getHttpServer());

/** 失败任务的重新执行报价（13 REQ-013） */
async function retryQuote(jobId: string) {
  const r = await c.user
    .post(`/api/v1/jobs/${jobId}/retry`)
    .set(IDEMPOTENCY_HEADER, key())
    .send({});
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { quoteId: string; dataRecipients: { agentId: string }[] };
}
const acceptQuote = (q: { quoteId: string; dataRecipients: { agentId: string }[] }, budget = 200) =>
  c.user
    .post('/api/v1/jobs')
    .set(IDEMPOTENCY_HEADER, key())
    .send({
      quoteId: q.quoteId,
      budgetCredits: budget,
      confirmedDataRecipients: q.dataRecipients.map((x) => x.agentId),
    });

async function rejected(credits = 100, budget = 200) {
  const agentId = await publish(c, credits);
  const { jobId, runId } = await orderAgent(c, agentId, budget);
  await finish(c, runId);
  const r = await review(c.user, jobId, { decision: 'reject', reason: REASON }, key());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { agentId, jobId, runId, caseId: r.body.case.id as string };
}

describe('B-01 / B-02 普通重新执行不能绕过验收；与验收并发不死锁', () => {
  it('两张重试报价：第一张受理后进入待验收，第二张受理返回 409，当前 Run 与冻结不变', async () => {
    const agentId = await publish(c, 100);
    const { jobId, runId } = await orderAgent(c, agentId, 200);
    await finish(c, runId, 'fail', []);
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('FAILED');
    const [qa, qb] = [await retryQuote(jobId), await retryQuote(jobId)];
    const a = await acceptQuote(qa);
    expect(a.status, JSON.stringify(a.body)).toBe(202);
    await finish(c, a.body.runId);
    const before = await db().job.findUniqueOrThrow({ where: { id: jobId } });
    expect(before.status).toBe('REVIEWING');

    const b = await acceptQuote(qb);
    expect(b.status).toBe(409);
    expect(b.body.code).toBe('INVALID_STATE');
    const after = await db().job.findUniqueOrThrow({ where: { id: jobId } });
    expect(after).toMatchObject({ status: 'REVIEWING', currentRunId: a.body.runId });
    expect(await db().run.count({ where: { jobId } })).toBe(2);
    expect(
      (await db().creditHold.findFirstOrThrow({ where: { runId: a.body.runId } })).status,
    ).toBe('HELD');
    expect(await balance(c)).toEqual({ available: 800, held: 200 });
  });

  it('验收与过期前的重试报价受理并发（每轮新任务、参数预取）：验收 200、受理 409，账目只结算一次', async () => {
    const agentId = await publish(c, 100);
    for (let i = 0; i < 3; i += 1) {
      const { jobId, runId } = await orderAgent(c, agentId, 200);
      await finish(c, runId, 'fail', []);
      const [qa, qb] = [await retryQuote(jobId), await retryQuote(jobId)];
      const a = await acceptQuote(qa);
      expect(a.status, JSON.stringify(a.body)).toBe(202);
      await finish(c, a.body.runId);
      // 先取好验收参数，两个请求同时发出，不让一方因额外的查询落后
      const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
      expect(view.status).toBe(200);
      const body = {
        decision: 'accept',
        runId: view.body.runId,
        settleCredits: view.body.settleCredits,
      };
      const [acc, retry] = await Promise.all([
        c.user.post(`/api/v1/jobs/${jobId}/review`).set(IDEMPOTENCY_HEADER, key()).send(body),
        acceptQuote(qb),
      ]);
      expect(acc.status, JSON.stringify(acc.body)).toBe(200);
      expect(retry.status, JSON.stringify(retry.body)).toBe(409);
      const job = await db().job.findUniqueOrThrow({ where: { id: jobId } });
      expect(job).toMatchObject({ status: 'COMPLETED', currentRunId: a.body.runId });
      expect(await db().run.count({ where: { jobId } })).toBe(2);
      const hold = await db().creditHold.findFirstOrThrow({ where: { runId: a.body.runId } });
      expect(hold.status).toBe('SETTLED');
      // 重试报价没有产生新冻结；本次冻结只结算一次
      expect(await db().creditHold.count({ where: { jobId } })).toBe(2);
      expect(await db().creditLedger.count({ where: { holdId: hold.id, type: 'SETTLE' } })).toBe(1);
    }
  });
});

describe('B-03 验收、拒绝、重做绑定用户确认的执行与金额', () => {
  it('页面停留在旧执行：拒绝重做后新执行进入待验收，旧确认框提交的验收与拒绝都返回 409，不误结算', async () => {
    const { jobId, runId } = await rejected();
    const r = await redo(c.user, jobId, 110, key());
    expect(r.status).toBe(202);
    await finish(c, r.body.runId);
    const stale = await review(
      c.user,
      jobId,
      { decision: 'accept', runId, settleCredits: 110 },
      key(),
    );
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('INVALID_STATE');
    const staleReject = await review(
      c.user,
      jobId,
      { decision: 'reject', runId, reason: REASON },
      key(),
    );
    expect(staleReject.status).toBe(409);
    const staleRedo = await redo(c.user, jobId, 110, key(), runId);
    expect(staleRedo.status).toBe(409);
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('REVIEWING');
    // 金额与页面不一致也拒绝
    const wrong = await review(
      c.user,
      jobId,
      { decision: 'accept', runId: r.body.runId, settleCredits: 1 },
      key(),
    );
    expect(wrong.status).toBe(409);
    const ok = await review(
      c.user,
      jobId,
      { decision: 'accept', runId: r.body.runId, settleCredits: 110 },
      key(),
    );
    expect(ok.status).toBe(200);
  });
});

describe('I-01 / I-02 / I-03 重做的配额、幂等与可执行性', () => {
  it('I-01：进行中任务已达上限时重做返回 429，原冻结与处理单不变', async () => {
    const { jobId, runId, caseId } = await rejected(10, 20);
    const other = await publish(c, 10, { name: '其他服务' });
    for (let i = 0; i < 5; i += 1) await orderAgent(c, other, 20);
    const r = await redo(c.user, jobId, 11, key());
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('QUOTA_EXCEEDED');
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('HELD');
    expect((await db().reviewCase.findUniqueOrThrow({ where: { id: caseId } })).status).toBe(
      'OPEN',
    );
    expect(await db().run.count({ where: { jobId } })).toBe(1);
  });

  it('I-02：同键不同请求优先返回幂等冲突（不先转人工）；过期键按新请求处理，绑定的旧执行返回 409', async () => {
    const { agentId, jobId, runId } = await rejected();
    const k1 = key();
    const first = await redo(c.user, jobId, 110, k1);
    expect(first.status).toBe(202);
    await finish(c, first.body.runId);
    const rc = await review(c.user, jobId, { decision: 'reject', reason: REASON }, key());
    await db().agent.update({ where: { id: agentId }, data: { status: 'PAUSED' } });
    const conflict = await redo(c.user, jobId, 110, k1);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(
      (await db().reviewCase.findUniqueOrThrow({ where: { id: rc.body.case.id } })).status,
    ).toBe('OPEN');
    // 首次记录过期后，同键同请求（绑定第一次的执行）不再重放：按新请求校验，执行已变化 → 409，不创建 Run
    await db().idempotencyRecord.updateMany({
      where: { key: k1 },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await redo(c.user, jobId, 110, k1, runId);
    expect(expired.status).toBe(409);
    expect(expired.body.code).toBe('INVALID_STATE');
    expect(await db().run.count({ where: { jobId } })).toBe(2);
    // 用户重做：原服务不可执行 → 转人工并提交；同键重放仍是 409，不重复处理
    const k2 = key();
    const blocked = await redo(c.user, jobId, 110, k2);
    expect(blocked.status).toBe(409);
    expect(
      (await db().reviewCase.findUniqueOrThrow({ where: { id: rc.body.case.id } })).status,
    ).toBe('MANUAL');
    const replay = await redo(c.user, jobId, 110, k2, first.body.runId);
    expect(replay.status).toBe(409);
    expect(replay.body.message).toBe(blocked.body.message);
  });

  it('I-03：人工批准重做时原服务不可执行：返回 409，处理单保持人工处理，不创建 Run、不动冻结', async () => {
    const { agentId, jobId, runId, caseId } = await rejected();
    await db().$transaction(async (tx) => {
      const job = (await acceptance.lockJob(tx, jobId))!;
      await acceptance.escalateOverdue(tx, job);
    });
    await db().agent.update({ where: { id: agentId }, data: { status: 'PAUSED' } });
    const admin = await db().user.create({
      data: {
        email: `adm-${Date.now()}@example.com`,
        passwordHash: 'x',
        nickname: 'a',
        roles: ['USER', 'ADMIN'],
      },
    });
    await expect(app.get(AcceptanceService).handle(caseId, 'redo', admin)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    });
    expect((await db().reviewCase.findUniqueOrThrow({ where: { id: caseId } })).status).toBe(
      'MANUAL',
    );
    expect(await db().run.count({ where: { jobId } })).toBe(1);
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('HELD');
  });
});

describe('R2-S01 幂等记录保存实际响应状态', () => {
  const status = async (k: string) =>
    (await db().idempotencyRecord.findFirstOrThrow({ where: { key: k } })).responseStatus;

  it('验收 200、重做受理 202、原服务不可执行转人工 409；同键重放状态不变', async () => {
    const r1 = await rejected();
    const k1 = key();
    const ok = await redo(c.user, r1.jobId, 110, k1, r1.runId);
    expect(ok.status, JSON.stringify(ok.body)).toBe(202);
    expect(await status(k1)).toBe(202);
    await finish(c, ok.body.runId);
    const k2 = key();
    const acc = await review(c.user, r1.jobId, { decision: 'accept' }, k2);
    expect(acc.status).toBe(200);
    expect(await status(k2)).toBe(200);

    const r2 = await rejected();
    await db().agent.update({ where: { id: r2.agentId }, data: { status: 'PAUSED' } });
    const k3 = key();
    const esc = await redo(c.user, r2.jobId, 110, k3, r2.runId);
    expect(esc.status).toBe(409);
    expect(await status(k3)).toBe(409);
    const again = await redo(c.user, r2.jobId, 110, k3, r2.runId);
    expect(again.status).toBe(409);
  });
});

describe('S-02 部分交付金额独立断言；取消后部分交付；旧 Run 交付的服务不能评价', () => {
  async function template() {
    await publish(c, 30, { capabilityId: 'text.copywrite', name: '文案' });
    await publish(c, 40, { capabilityId: 'image.generate', name: '配图' });
    return orderTemplate(c, 500);
  }

  it('部分交付：服务费 30、平台费 3（10%）、结算 33、释放 467', async () => {
    const { jobId, runId } = await template();
    await finish(c, runId, 'fail', ['copy']);
    const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    expect(view.body).toMatchObject({
      serviceCredits: 30,
      platformFee: 3,
      settleCredits: 33,
      releaseCredits: 467,
    });
    const r = await review(c.user, jobId, { decision: 'accept' }, key());
    expect(r.body).toMatchObject({ settledCredits: 33, releasedCredits: 467 });
  });

  it('部分成功后取消：进入部分交付待验收，冻结保留', async () => {
    const { jobId, runId } = await template();
    await finish(c, runId, 'cancel', ['copy']);
    expect(await db().job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: true,
    });
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('HELD');
  });

  it('旧 Run 交付文案与配图被拒绝重做，新 Run 只交付文案并验收：配图服务不能评价（403）', async () => {
    const { jobId, runId } = await template();
    await finish(c, runId);
    await review(c.user, jobId, { decision: 'reject', reason: REASON }, key());
    const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    const r = await redo(c.user, jobId, view.body.redoCredits, key());
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await finish(c, r.body.runId, 'fail', ['copy']);
    expect((await review(c.user, jobId, { decision: 'accept' }, key())).status).toBe(200);
    const items = view.body.items as { nodeId: string; agentId: string }[];
    const image = items.find((i) => i.nodeId === 'image')!.agentId;
    const copy = items.find((i) => i.nodeId === 'copy')!.agentId;
    const rate = (agentId: string) =>
      c.user.post(`/api/v1/jobs/${jobId}/ratings`).send({ agentId, rating: 5 });
    expect((await rate(image)).status).toBe(403);
    expect((await rate(copy)).status).toBe(200);
  });
});

describe('I-05 对账独立计算应收额', () => {
  it('平台费与消费额同时被改：SETTLEMENT_AMOUNT；明细重复同一报价项：SETTLEMENT_ITEMS', async () => {
    const agentId = await publish(c, 300);
    const { jobId, runId } = await orderAgent(c, agentId, 400);
    await finish(c, runId);
    expect((await review(c.user, jobId, { decision: 'accept' }, key())).status).toBe(200);
    const hold = await db().creditHold.findFirstOrThrow({ where: { runId } });
    const tamper = (sql: string) =>
      db().$transaction(async (tx) => {
        await tx.$executeRawUnsafe('ALTER TABLE credit_holds DISABLE TRIGGER USER');
        await tx.$executeRawUnsafe(sql);
        await tx.$executeRawUnsafe('ALTER TABLE credit_holds ENABLE TRIGGER USER');
      });
    await tamper(
      `UPDATE credit_holds SET platform_fee = platform_fee + 20, consumed = consumed + 20 WHERE id = '${hold.id}'`,
    );
    expect((await acceptance.reconcileSettlements(db(), { jobId })).map((d) => d.kind)).toEqual([
      'SETTLEMENT_AMOUNT',
    ]);
    await tamper(
      `UPDATE credit_holds SET platform_fee = platform_fee - 20, consumed = consumed - 20,
        settlement_items = settlement_items || settlement_items WHERE id = '${hold.id}'`,
    );
    expect(
      (await acceptance.reconcileSettlements(db(), { jobId })).map((d) => d.kind).sort(),
    ).toEqual(['SETTLEMENT_AMOUNT', 'SETTLEMENT_ITEMS']);
  });
});

describe('I-06 / S-01 游标', () => {
  it('统计刷新后旧的评分排序游标失效（400，提示从第一页重新查询）', async () => {
    const a = await publish(c, 10, { name: '游标 A' });
    const b = await publish(c, 10, { name: '游标 B' });
    for (const id of [a, b])
      await db().agentRatingStat.create({
        data: { agentId: id, windowDays: 90, refreshedAt: new Date(Date.now() - 60_000) },
      });
    const p1 = await http().get('/api/v1/agents?sort=rating&limit=1');
    expect(p1.status).toBe(200);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await http().get(`/api/v1/agents?sort=rating&limit=1&cursor=${p1.body.nextCursor}`);
    expect(p2.status).toBe(200);
    await db().agentRatingStat.updateMany({ data: { refreshedAt: new Date() } });
    const stale = await http().get(
      `/api/v1/agents?sort=rating&limit=1&cursor=${p1.body.nextCursor}`,
    );
    expect(stale.status).toBe(400);
    expect(stale.body.message).toContain('从第一页重新查询');
  });

  it('R2-I01：查询期间统计刷新：续页 400；首页重试后游标带新版本；持续刷新返回 503', async () => {
    const a = await publish(c, 10, { name: '竞态 A' });
    const b = await publish(c, 10, { name: '竞态 B' });
    for (const id of [a, b])
      await db().agentRatingStat.create({
        data: { agentId: id, windowDays: 90, refreshedAt: new Date(Date.now() - 60_000) },
      });
    const svc = app.get(MarketplaceService) as unknown as Record<
      string,
      (...a: unknown[]) => unknown
    >;
    const orig = svc.collect!;
    let bumps = 0;
    let tick = 0;
    // 在两次读取统计版本之间模拟 Worker 整体刷新
    svc.collect = async function (this: unknown, ...args: unknown[]) {
      const page = await orig.apply(this, args);
      if (bumps > 0) {
        bumps -= 1;
        tick += 1;
        await db().agentRatingStat.updateMany({
          data: { refreshedAt: new Date(Date.now() + tick * 1000) },
        });
      }
      return page;
    };
    try {
      const p1 = await http().get('/api/v1/agents?sort=rating&limit=1');
      expect(p1.status).toBe(200);
      bumps = 1;
      const raced = await http().get(
        `/api/v1/agents?sort=rating&limit=1&cursor=${p1.body.nextCursor}`,
      );
      expect(raced.status).toBe(400);
      expect(raced.body.message).toContain('从第一页重新查询');

      bumps = 1;
      const first = await http().get('/api/v1/agents?sort=rating&limit=1');
      expect(first.status).toBe(200);
      const next = await http().get(
        `/api/v1/agents?sort=rating&limit=1&cursor=${first.body.nextCursor}`,
      );
      expect(next.status, JSON.stringify(next.body)).toBe(200);

      bumps = 3;
      const unstable = await http().get('/api/v1/agents?sort=recommended&limit=1');
      expect(unstable.status).toBe(503);
    } finally {
      svc.collect = orig;
    }
  });

  it('公开评价游标：0 年、扩展年份、空游标、无效编码一律 400', async () => {
    const agentId = await publish(c, 10);
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const id = '00000000-0000-4000-8000-000000000000';
    for (const cursor of [
      enc({ t: '0000-01-01T00:00:00.000Z', id }),
      enc({ t: '+010000-01-01T00:00:00.000Z', id }),
      '',
      '%%%',
    ]) {
      const r = await http().get(
        `/api/v1/agents/${agentId}/reviews?cursor=${encodeURIComponent(cursor)}`,
      );
      expect(r.status, cursor).toBe(400);
    }
  });
});
