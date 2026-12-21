import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import * as runs from '../src/repositories/runs';
import { resetDatabase } from '../src/test-utils/reset';
import { balance } from './credits-fixtures';
import { makeRun } from './jobs-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
beforeEach(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

const errOf = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: unknown) => String((e as Error).message),
  );

describe('13 TASK-001 数据约束', () => {
  it('报价总额必须等于服务费 + 平台费；预算为正；Run 序号 ≥ 1', async () => {
    const r = await makeRun(prisma);
    expect(
      await errOf(prisma.quote.update({ where: { id: r.quoteId }, data: { total: 999 } })),
    ).toMatch(/quotes_total_check|check constraint/i);
    expect(
      await errOf(prisma.job.update({ where: { id: r.jobId }, data: { budgetCredits: 0 } })),
    ).toMatch(/check constraint/i);
    expect(await errOf(prisma.run.update({ where: { id: r.runId }, data: { runNo: 0 } }))).toMatch(
      /check constraint/i,
    );
  });

  it('冻结的 jobId/quoteId 必须指向真实记录（外键）', async () => {
    const r = await makeRun(prisma);
    expect(
      await errOf(
        prisma.creditHold.update({ where: { id: r.holdId }, data: { jobId: randomUUID() } }),
      ),
    ).toMatch(/foreign key/i);
  });

  it('终态不可逆：SUCCEEDED 的 Run、节点、调用不能被改回非终态；COMPLETED 的任务不能离开', async () => {
    const r = await makeRun(prisma);
    await prisma.run.update({ where: { id: r.runId }, data: { status: 'SUCCEEDED' } });
    expect(
      await errOf(prisma.run.update({ where: { id: r.runId }, data: { status: 'RUNNING' } })),
    ).toMatch(/终态|terminal|P0001/i);
    await prisma.nodeRun.update({ where: { id: r.nodeRunId }, data: { status: 'SKIPPED' } });
    expect(
      await errOf(
        prisma.nodeRun.update({ where: { id: r.nodeRunId }, data: { status: 'RUNNING' } }),
      ),
    ).toMatch(/终态|terminal|P0001/i);
    await prisma.job.update({ where: { id: r.jobId }, data: { status: 'COMPLETED' } });
    expect(
      await errOf(prisma.job.update({ where: { id: r.jobId }, data: { status: 'FAILED' } })),
    ).toMatch(/终态|terminal|P0001/i);
    // 终态内的其他字段（如迟到结果观测、完成时间）仍可写
    await prisma.run.update({ where: { id: r.runId }, data: { errorMessage: 'late' } });
  });

  it('Run 事件只能追加，不能修改或删除', async () => {
    const r = await makeRun(prisma);
    await runs.appendRunEvent(prisma, r.runId, 'job.queued');
    expect(
      await errOf(
        prisma.runEvent.update({
          where: { runId_seq: { runId: r.runId, seq: 1 } },
          data: { type: 'x' },
        }),
      ),
    ).not.toBe('OK');
    expect(await errOf(prisma.runEvent.deleteMany({ where: { runId: r.runId } }))).not.toBe('OK');
  });
});

describe('13 TASK-002 条件状态转移', () => {
  it('只按转移表推进：不允许的来源不生效', async () => {
    const r = await makeRun(prisma);
    expect(await runs.transition(prisma, 'run', r.runId, 'SUCCEEDED')).toBe(false); // QUEUED 不能直接成功
    expect(await runs.transition(prisma, 'run', r.runId, 'RUNNING')).toBe(true);
    expect(await runs.transition(prisma, 'run', r.runId, 'RUNNING')).toBe(false);
    await expect(runs.transition(prisma, 'run', r.runId, 'QUEUED')).rejects.toThrow();
  });

  it('并发两个终态写入只有一个生效', async () => {
    const r = await makeRun(prisma);
    await runs.transition(prisma, 'run', r.runId, 'RUNNING');
    const results = await Promise.all([
      runs.transition(prisma, 'run', r.runId, 'SUCCEEDED'),
      runs.transition(prisma, 'run', r.runId, 'FAILED'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('附加条件（fencing token）不匹配时不生效', async () => {
    const r = await makeRun(prisma);
    const inv = await prisma.agentInvocation.create({
      data: {
        nodeRunId: r.nodeRunId,
        agentId: r.version.agentId,
        agentVersionId: r.version.versionId,
        idempotencyKey: randomUUID(),
        inputDigest: 'x',
        deadline: new Date(Date.now() + 60_000),
        leaseFence: 7n,
      },
    });
    expect(
      await runs.transition(prisma, 'invocation', inv.id, 'SENT', {}, { leaseFence: 6n }),
    ).toBe(false);
    expect(
      await runs.transition(prisma, 'invocation', inv.id, 'SENT', {}, { leaseFence: 7n }),
    ).toBe(true);
  });
});

describe('13 TASK-003 事件序号与 Outbox', () => {
  it('并发写入 100 个事件：序号 1–100 无空洞无重复', async () => {
    const r = await makeRun(prisma);
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        prisma.$transaction((tx) =>
          runs.appendRunEvent(tx, r.runId, 'node.ready', { attemptNo: i }),
        ),
      ),
    );
    const seqs = (await prisma.runEvent.findMany({ where: { runId: r.runId } })).map((e) => e.seq);
    expect(seqs.sort((a, b) => a - b)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect((await prisma.run.findUniqueOrThrow({ where: { id: r.runId } })).lastEventSeq).toBe(100);
  });

  it('载荷只含摘要字段：额外字段被拒绝，事务回滚不留序号空洞', async () => {
    const r = await makeRun(prisma);
    await expect(
      prisma.$transaction(async (tx) => {
        await runs.appendRunEvent(tx, r.runId, 'run.started');
        await runs.appendRunEvent(tx, r.runId, 'run.failed', { raw: 'secret' } as never);
      }),
    ).rejects.toThrow();
    expect(await prisma.runEvent.count({ where: { runId: r.runId } })).toBe(0);
    expect(await runs.appendRunEvent(prisma, r.runId, 'run.started')).toBe(1);
  });

  it('Outbox 同一业务键只写一条', async () => {
    expect(await runs.enqueueOutbox(prisma, 'agent-dispatch', { nodeRunId: 'a' }, 'k1')).toBe(true);
    expect(await runs.enqueueOutbox(prisma, 'agent-dispatch', { nodeRunId: 'a' }, 'k1')).toBe(
      false,
    );
    expect(await prisma.outboxEvent.count()).toBe(1);
  });
});

describe('13 Run 终态处理', () => {
  it('failRun：节点失败、任务失败、冻结全部释放并记事件', async () => {
    const r = await makeRun(prisma, { budget: 100, grant: 1000 });
    expect(await balance(prisma, r.ownerId)).toEqual({ available: 900, held: 100 });
    await prisma.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, r.runId))!;
      expect(await runs.failRun(tx, run, { errorCode: 'X', message: 'boom' })).toBe(true);
      expect(await runs.failRun(tx, run, { errorCode: 'X', message: 'boom' })).toBe(false);
    });
    expect(await balance(prisma, r.ownerId)).toEqual({ available: 1000, held: 0 });
    expect((await prisma.nodeRun.findUniqueOrThrow({ where: { id: r.nodeRunId } })).status).toBe(
      'FAILED',
    );
    expect((await prisma.job.findUniqueOrThrow({ where: { id: r.jobId } })).status).toBe('FAILED');
    const types = (
      await prisma.runEvent.findMany({ where: { runId: r.runId }, orderBy: { seq: 'asc' } })
    ).map((e) => e.type);
    expect(types).toEqual(['node.failed', 'run.failed', 'credit.updated']);
  });

  it('cancelRun：排队中的 Run 取消，冻结全部释放；已成功的 Run 不能取消', async () => {
    const r = await makeRun(prisma);
    await prisma.$transaction(async (tx) => {
      expect(await runs.cancelRun(tx, (await runs.lockRun(tx, r.runId))!)).toBe('CANCELLED');
    });
    expect(await balance(prisma, r.ownerId)).toEqual({ available: 1000, held: 0 });
    expect((await prisma.job.findUniqueOrThrow({ where: { id: r.jobId } })).status).toBe(
      'CANCELLED',
    );
    const s = await makeRun(prisma);
    await runs.transition(prisma, 'run', s.runId, 'RUNNING');
    await prisma.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, s.runId))!;
      expect(await runs.succeedRun(tx, run)).toBe(true);
      expect(await runs.cancelRun(tx, run)).toBeNull();
    });
    expect((await prisma.creditHold.findUniqueOrThrow({ where: { id: s.holdId } })).status).toBe(
      'HELD',
    );
  });
});
