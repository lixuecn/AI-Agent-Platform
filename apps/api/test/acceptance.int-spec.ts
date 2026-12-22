import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, prismaOf, registerUser } from './helpers.js';
import {
  balance,
  type Ctx,
  eventTypes,
  finish,
  orderAgent,
  orderTemplate,
  publish,
  REASON,
  review,
  setup,
} from './acceptance-fixtures.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let c: Ctx;
beforeEach(async () => {
  c = await setup(app, 'acc');
});
const db = () => prismaOf(app);

describe('16 REQ-001 验收通过与结算', () => {
  it('AT-25：冻结 400、报价 330 → 结算 330、释放 400 − 330 = 70；奖励发放；任务完成与事件；同键重放不重复记账', async () => {
    const agentId = await publish(c, 300);
    const { jobId, runId } = await orderAgent(c, agentId, 400);
    expect(await balance(c)).toEqual({ available: 600, held: 400 });
    await finish(c, runId);
    expect(await db().job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: false,
    });

    const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({
      canAccept: true,
      canReject: true,
      canRedo: false,
      partial: false,
      heldCredits: 400,
      serviceCredits: 300,
      platformFee: 30,
      settleCredits: 330,
      releaseCredits: 70,
      redoCredits: 330,
      items: [{ agentId, serviceCredits: 300, delivered: true }],
    });

    const res = await review(c.user, jobId, { decision: 'accept' }, 'acc-key-1');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      jobId,
      runId,
      status: 'COMPLETED',
      settledCredits: 330,
      releasedCredits: 70,
    });
    const job = await db().job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('COMPLETED');
    expect(job.completedAt).not.toBeNull();
    const hold = await db().creditHold.findFirstOrThrow({ where: { runId } });
    expect(hold).toMatchObject({ status: 'SETTLED', amount: 400, consumed: 330, platformFee: 30 });
    expect(await balance(c)).toEqual({ available: 670, held: 0 });
    const ledger = await db().creditLedger.findMany({
      where: { holdId: hold.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(ledger.map((l) => [l.type, l.deltaAvailable, l.deltaHeld])).toEqual([
      ['HOLD', -400, 400],
      ['SETTLE', 0, -330],
      ['RELEASE', 70, -70],
    ]);
    const rewards = await db().developerRewardLedger.findMany({ where: { jobId } });
    expect(rewards).toHaveLength(1);
    expect(rewards[0]).toMatchObject({ type: 'GRANT', rewardPoints: 300 });
    const types = await eventTypes(c, runId);
    expect(types.slice(-2)).toEqual(['job.completed', 'credit.updated']);
    expect(
      await db().outboxEvent.count({
        where: { topic: 'settlement', dedupKey: `settlement:${jobId}` },
      }),
    ).toBe(1);

    // 同键重放：返回同一结果，不重复记账
    const again = await review(c.user, jobId, { decision: 'accept' }, 'acc-key-1');
    expect(again.status).toBe(200);
    expect(again.body).toEqual(res.body);
    expect(await db().creditLedger.count({ where: { holdId: hold.id } })).toBe(3);
    expect(await db().developerRewardLedger.count({ where: { jobId } })).toBe(1);
    // 不同键再次验收：已完成 → 409
    const other = await review(c.user, jobId, { decision: 'accept' }, 'acc-key-2');
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('INVALID_STATE');
  });

  it('AT-25 并发：两个不同键的验收同时提交，只有一个成功，只产生一组结算与奖励流水', async () => {
    const agentId = await publish(c, 300);
    const { jobId, runId } = await orderAgent(c, agentId, 400);
    await finish(c, runId);
    const results = await Promise.all(
      ['key-p-1-0000', 'key-p-2-0000', 'key-p-3-0000'].map((k) =>
        review(c.user, jobId, { decision: 'accept' }, k),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const hold = await db().creditHold.findFirstOrThrow({ where: { runId } });
    expect(await db().creditLedger.count({ where: { holdId: hold.id, type: 'SETTLE' } })).toBe(1);
    expect(await db().creditLedger.count({ where: { holdId: hold.id, type: 'RELEASE' } })).toBe(1);
    expect(await db().developerRewardLedger.count({ where: { jobId } })).toBe(1);
    expect(await balance(c)).toEqual({ available: 670, held: 0 });
  });

  it('前置条件：缺少幂等键 400；他人任务 404；未进入待验收 409；免费服务结算 0、全部释放、不发奖励', async () => {
    const agentId = await publish(c, 300);
    const { jobId, runId } = await orderAgent(c, agentId, 400);
    const noKey = await review(c.user, jobId, { decision: 'accept' });
    expect(noKey.status).toBe(400);
    const early = await review(c.user, jobId, { decision: 'accept' }, 'key-early-0000');
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('INVALID_STATE');
    await finish(c, runId);
    const stranger = await registerUser(app, `stranger-${Date.now()}@example.com`);
    const other = await review(
      stranger,
      jobId,
      { decision: 'accept', runId, settleCredits: 330 },
      'key-x-1-0000',
    );
    expect(other.status).toBe(404);
    expect((await stranger.agent.get(`/api/v1/jobs/${jobId}/acceptance`)).status).toBe(404);

    const free = await publish(c, 0, { name: '免费服务' });
    const f = await orderAgent(c, free, 50);
    await finish(c, f.runId);
    const ok = await review(c.user, f.jobId, { decision: 'accept' }, 'key-free-1-0000');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ settledCredits: 0, releasedCredits: 50 });
    expect(await db().developerRewardLedger.count({ where: { jobId: f.jobId } })).toBe(0);
  });
});

describe('16 REQ-002 部分交付', () => {
  it('工作流失败但有已交付节点 → 待验收（冻结保留）；验收只结算已交付项与对应平台费，其余释放', async () => {
    await publish(c, 30, { capabilityId: 'text.copywrite', name: '文案' });
    await publish(c, 40, { capabilityId: 'image.generate', name: '配图' });
    const { jobId, runId } = await orderTemplate(c, 500);
    await finish(c, runId, 'fail', ['copy']);
    expect(await db().job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: true,
    });
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('HELD');
    expect(await eventTypes(c, runId)).toContain('job.reviewing');

    const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    expect(view.status).toBe(200);
    const items = view.body.items as { nodeId: string; delivered: boolean }[];
    expect(items.map((i) => [i.nodeId, i.delivered]).sort()).toEqual([
      ['copy', true],
      ['image', false],
    ]);
    expect(view.body).toMatchObject({ partial: true, serviceCredits: 30, heldCredits: 500 });
    const fee = view.body.platformFee as number;
    expect(view.body.settleCredits).toBe(30 + fee);

    const res = await review(c.user, jobId, { decision: 'accept' }, 'partial-1');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ settledCredits: 30 + fee, releasedCredits: 500 - 30 - fee });
    const rewards = await db().developerRewardLedger.findMany({ where: { jobId } });
    expect(rewards.map((r) => r.rewardPoints)).toEqual([30]);
  });

  it('工作流失败且没有交付的节点 → 任务失败、冻结全部释放（不进入待验收）', async () => {
    await publish(c, 30, { capabilityId: 'text.copywrite', name: '文案' });
    await publish(c, 40, { capabilityId: 'image.generate', name: '配图' });
    const { jobId, runId } = await orderTemplate(c, 500);
    await finish(c, runId, 'fail', []);
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('FAILED');
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('RELEASED');
  });
});

describe('16 REQ-003.01 拒绝', () => {
  it('原因 10–1000 字符；拒绝后任务仍待验收、冻结不变、处理单 OPEN；重复拒绝 409；之后验收通过 → 处理单 ACCEPTED', async () => {
    const agentId = await publish(c, 100);
    const { jobId, runId } = await orderAgent(c, agentId, 200);
    await finish(c, runId);
    const short = await review(
      c.user,
      jobId,
      { decision: 'reject', reason: '太短' },
      'key-r-0-0000',
    );
    expect(short.status).toBe(400);
    const res = await review(
      c.user,
      jobId,
      { decision: 'reject', reason: REASON, expectation: '突出产地与口味' },
      'key-r-1-0000',
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.case).toMatchObject({
      kind: 'REJECTED',
      status: 'OPEN',
      reason: REASON,
      expectation: '突出产地与口味',
      overLimit: false,
    });
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('REVIEWING');
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('HELD');
    expect(await balance(c)).toEqual({ available: 800, held: 200 });
    expect(await eventTypes(c, runId)).toContain('job.rejected');

    const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    expect(view.body).toMatchObject({ canAccept: true, canReject: false, canRedo: true });
    const again = await review(
      c.user,
      jobId,
      { decision: 'reject', reason: REASON },
      'key-r-2-0000',
    );
    expect(again.status).toBe(409);

    // 拒绝原因不可修改（触发器）
    await expect(
      db().reviewCase.update({
        where: { id: res.body.case.id },
        data: { reason: '改成别的原因了吗' },
      }),
    ).rejects.toThrow();

    const ok = await review(c.user, jobId, { decision: 'accept' }, 'key-r-3-0000');
    expect(ok.status).toBe(200);
    expect(
      (await db().reviewCase.findUniqueOrThrow({ where: { id: res.body.case.id } })).status,
    ).toBe('ACCEPTED');
  });
});
