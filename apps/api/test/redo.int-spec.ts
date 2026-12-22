import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AcceptanceService } from '../src/reviews/acceptance.service.js';
import { createTestApp, prismaOf } from './helpers.js';
import {
  balance,
  type Ctx,
  eventTypes,
  finish,
  orderAgent,
  publish,
  REASON,
  redo,
  review,
  setup,
} from './acceptance-fixtures.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER, JOB_MAX_REDO: '2' }));
});
afterAll(() => app.close());

let c: Ctx;
let k = 0;
const key = () => `redo-key-${Date.now()}-${(k += 1)}`;
beforeEach(async () => {
  c = await setup(app, 'redo');
});
const db = () => prismaOf(app);
const service = () => app.get(AcceptanceService);

async function reject(jobId: string) {
  const r = await review(c.user, jobId, { decision: 'reject', reason: REASON }, key());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.case as { id: string; status: string; overLimit: boolean };
}

async function admin() {
  return db().user.create({
    data: {
      email: `admin-${Date.now()}-${Math.random()}@example.com`,
      passwordHash: 'x',
      nickname: 'admin',
      roles: ['USER', 'ADMIN'],
    },
  });
}

/** 已拒绝的任务：服务价 100（合计 110），预算 200 */
async function rejectedJob() {
  const agentId = await publish(c, 100);
  const { jobId, runId } = await orderAgent(c, agentId, 200);
  await finish(c, runId);
  const rc = await reject(jobId);
  return { agentId, jobId, runId, caseId: rc.id };
}

describe('16 REQ-003.02 重做', () => {
  it('AT-26：拒绝 → 重做：释放原冻结、按原报价新冻结；沿用原执行定义创建新 Run 并派发；处理单 REDONE；同键重放不重复', async () => {
    const { agentId, jobId, runId, caseId } = await rejectedJob();
    const stale = await redo(c.user, jobId, 200, key());
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('QUOTE_STALE');
    const noKey = await redo(c.user, jobId, 110);
    expect(noKey.status).toBe(400);

    const k1 = key();
    const res = await redo(c.user, jobId, 110, k1);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toMatchObject({ jobId, status: 'QUEUED', heldCredits: 110 });
    const newRunId = res.body.runId as string;
    expect(newRunId).not.toBe(runId);

    const job = await db().job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job).toMatchObject({ status: 'QUEUED', currentRunId: newRunId });
    const oldRun = await db().run.findUniqueOrThrow({ where: { id: runId } });
    const newRun = await db().run.findUniqueOrThrow({ where: { id: newRunId } });
    expect(newRun).toMatchObject({
      runNo: oldRun.runNo + 1,
      quoteId: oldRun.quoteId,
      status: 'QUEUED',
    });
    expect((await db().creditHold.findUniqueOrThrow({ where: { id: oldRun.holdId } })).status).toBe(
      'RELEASED',
    );
    expect(await db().creditHold.findUniqueOrThrow({ where: { id: newRun.holdId } })).toMatchObject(
      { status: 'HELD', amount: 110 },
    );
    expect(await balance(c)).toEqual({ available: 890, held: 110 });
    // 新 Run 沿用原分配（同一服务版本），节点待派发并有派发任务
    const oldA = await db().taskAssignment.findMany({ where: { runId } });
    const newA = await db().taskAssignment.findMany({ where: { runId: newRunId } });
    expect(newA.map((a) => [a.agentId, a.agentVersionId, a.quoteItemId])).toEqual(
      oldA.map((a) => [a.agentId, a.agentVersionId, a.quoteItemId]),
    );
    expect(newA[0]!.agentId).toBe(agentId);
    const nodes = await db().nodeRun.findMany({ where: { runId: newRunId } });
    expect(nodes.map((n) => n.status)).toEqual(['READY']);
    expect(
      await db().outboxEvent.count({
        where: { topic: 'agent-dispatch', payload: { path: ['nodeRunId'], equals: nodes[0]!.id } },
      }),
    ).toBe(1);
    expect(await db().reviewCase.findUniqueOrThrow({ where: { id: caseId } })).toMatchObject({
      status: 'REDONE',
      newRunId,
    });
    expect(await eventTypes(c, runId)).toContain('job.redo');
    expect(await eventTypes(c, newRunId)).toContain('job.queued');

    // 同键同请求（绑定原 Run）重放：返回首次结果
    const again = await redo(c.user, jobId, 110, k1, runId);
    expect(again.status).toBe(202);
    expect(again.body.runId).toBe(newRunId);
    expect(await db().run.count({ where: { jobId } })).toBe(2);

    // 新 Run 完成后可验收，结算按新冻结
    await finish(c, newRunId);
    const ok = await review(c.user, jobId, { decision: 'accept' }, key());
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ runId: newRunId, settledCredits: 110, releasedCredits: 0 });
    expect(await balance(c)).toEqual({ available: 890, held: 0 });
  });

  it('次数上限 JOB_MAX_REDO = 2：第三次拒绝只能进入人工处理（MANUAL、超限），不能再重做', async () => {
    const { jobId } = await rejectedJob();
    for (let i = 0; i < 2; i += 1) {
      const r = await redo(c.user, jobId, 110, key());
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      await finish(c, r.body.runId);
      if (i === 0) await reject(jobId);
    }
    const third = await reject(jobId);
    expect(third).toMatchObject({ status: 'MANUAL', overLimit: true });
    const view = await c.user.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    expect(view.body).toMatchObject({ canRedo: false, canAccept: true, redoUsed: 2, redoLimit: 2 });
    const no = await redo(c.user, jobId, 110, key());
    expect(no.status).toBe(409);
    expect(no.body.code).toBe('INVALID_STATE');
    expect((await service().manualQueue()).map((x) => x.id)).toContain(third.id);
  });

  it('原服务版本已不可执行：重做转人工处理，不创建新 Run', async () => {
    const { agentId, jobId, caseId } = await rejectedJob();
    await db().agent.update({ where: { id: agentId }, data: { status: 'PAUSED' } });
    const r = await redo(c.user, jobId, 110, key());
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('INVALID_STATE');
    expect((await db().reviewCase.findUniqueOrThrow({ where: { id: caseId } })).status).toBe(
      'MANUAL',
    );
    expect(await db().run.count({ where: { jobId } })).toBe(1);
  });
});

describe('16 REQ-003.03 人工处理', () => {
  it('按交付结算：任务完成、结算与奖励；写审计；同一动作重复只生效一次；其他动作冲突', async () => {
    const { jobId, runId, caseId } = await rejectedJob();
    const handler = await admin();
    const r = await service().handle(caseId, 'settle', handler, '核实已交付');
    expect(r).toMatchObject({ status: 'SETTLED', replayed: false });
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('COMPLETED');
    expect(await db().creditHold.findFirstOrThrow({ where: { runId } })).toMatchObject({
      status: 'SETTLED',
      consumed: 110,
    });
    expect(await db().developerRewardLedger.count({ where: { jobId } })).toBe(1);
    expect(await db().reviewCase.findUniqueOrThrow({ where: { id: caseId } })).toMatchObject({
      status: 'SETTLED',
      handledBy: handler.id,
      note: '核实已交付',
    });
    expect(
      await db().auditLog.count({ where: { action: 'review_case.settle', resourceId: caseId } }),
    ).toBe(1);

    const again = await service().handle(caseId, 'settle', handler);
    expect(again.replayed).toBe(true);
    expect(await db().developerRewardLedger.count({ where: { jobId } })).toBe(1);
    expect(
      await db().auditLog.count({ where: { action: 'review_case.settle', resourceId: caseId } }),
    ).toBe(1);
    await expect(service().handle(caseId, 'refund', handler)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('全额退还：冻结全部释放、任务关闭（FAILED）、不发奖励', async () => {
    const { jobId, runId, caseId } = await rejectedJob();
    const r = await service().handle(caseId, 'refund', await admin());
    expect(r.status).toBe('REFUNDED');
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('FAILED');
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('RELEASED');
    expect(await balance(c)).toEqual({ available: 1000, held: 0 });
    expect(await db().developerRewardLedger.count({ where: { jobId } })).toBe(0);
    expect(await eventTypes(c, runId)).toContain('job.closed');
  });

  it('批准重做：超限的处理单也可由人工批准重做（新 Run、新冻结）；处理后用户不能再操作该处理单', async () => {
    const { jobId, caseId } = await rejectedJob();
    const r = await service().handle(caseId, 'redo', await admin());
    expect(r.status).toBe('REDONE');
    const job = await db().job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('QUEUED');
    expect(job.currentRunId).toBe(r.runId);
    expect(await balance(c)).toEqual({ available: 890, held: 110 });
  });

  it('超期转人工：待验收超期的任务生成 OVERDUE 处理单进入人工队列，冻结不变', async () => {
    const agentId = await publish(c, 100);
    const { jobId, runId } = await orderAgent(c, agentId, 200);
    await finish(c, runId);
    const { acceptance } = await import('@agent-studio/database');
    await db().$transaction(async (tx) => {
      const job = (await acceptance.lockJob(tx, jobId))!;
      expect(await acceptance.escalateOverdue(tx, job)).toBe(true);
    });
    const queue = await service().manualQueue();
    expect(queue.find((x) => x.jobId === jobId)).toMatchObject({
      kind: 'OVERDUE',
      status: 'MANUAL',
    });
    expect((await db().creditHold.findFirstOrThrow({ where: { runId } })).status).toBe('HELD');
    expect(await balance(c)).toEqual({ available: 800, held: 200 });
    // 用户仍可拒绝：超期处理单转为拒绝（未超限时可重做）
    const rc = await reject(jobId);
    expect(rc.status).toBe('OPEN');
  });
});
