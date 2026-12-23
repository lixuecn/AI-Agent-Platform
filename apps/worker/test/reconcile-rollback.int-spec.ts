/**
 * 18 第 3 轮 R3-A02 / R3-A01（第二批补齐）：
 * - 核对写回在 finishReconcile 返回 false 时整体回滚（锁内复核后该分支只作防御，需注入）；
 * - 核对补投扫描在超过 100 条积压、前 100 条都有近期投递时，后面丢失的仍会补投。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPrismaClient,
  credits,
  reconciliations,
  resetDatabase,
} from '@agent-studio/database';
import type { ExecDeps } from '../src/execution/deps';
import { dispatchNode } from '../src/execution/dispatch';
import { applyReconcile } from '../src/execution/reconcile';
import { recoverOnce } from '../src/execution/recovery';
import { pollInvocation } from '../src/execution/status';
import {
  acceptJob,
  asyncAccepted,
  makeDeps,
  publishAgent,
  startStub,
  stateOf,
  taskStatus,
} from './exec-fixtures';

/** 注入点：为 true 时 finishReconcile 先真实执行（条件更新已写入），再报告失败，验证事务整体回滚 */
const inject = vi.hoisted(() => ({ finishFails: false }));
vi.mock('@agent-studio/database', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@agent-studio/database')>();
  return {
    ...orig,
    reconciliations: {
      ...orig.reconciliations,
      finishReconcile: async (...args: Parameters<typeof orig.reconciliations.finishReconcile>) => {
        const ok = await orig.reconciliations.finishReconcile(...args);
        return inject.finishFails ? false : ok;
      },
    },
  };
});

const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
let stub: Awaited<ReturnType<typeof startStub>>;
let deps: ExecDeps;

beforeAll(async () => {
  stub = await startStub();
  deps = makeDeps(db, mkdtempSync(path.join(os.tmpdir(), 'worker-reconcile-rb-')));
});
afterAll(async () => {
  await stub.close();
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  stub.requests.length = 0;
  inject.finishFails = false;
});

const admin = () =>
  db.user.create({
    data: {
      email: `admin-${randomUUID()}@example.com`,
      passwordHash: 'x',
      nickname: 'a',
      roles: ['USER', 'ADMIN'],
    },
  });

/** 异步服务受理后超过执行期限 → 调用 UNKNOWN、Run UNKNOWN_OUTCOME（13 的真实路径） */
async function unknownJob() {
  const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
  const ids = await acceptJob(db, a);
  stub.set((req) => (req.method === 'POST' ? asyncAccepted(req) : taskStatus('x', 'RUNNING')));
  expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
  const inv = (await stateOf(db, ids)).inv!;
  await db.agentInvocation.update({
    where: { id: inv.id },
    data: { deadline: new Date(Date.now() - 1) },
  });
  expect(await pollInvocation(deps, inv.id, 1)).toBe('unknown');
  return { ids, invId: inv.id };
}

describe('R3-A02 核对写回：finishReconcile 返回 false 时整体回滚', () => {
  it('业务推进与核对记录都不提交；认领到期后可重新认领并正常生效', async () => {
    const { ids, invId } = await unknownJob();
    const actor = await admin();
    const { reconciliation } = await db.$transaction((tx) =>
      reconciliations.requestReconcile(tx, {
        invocationId: invId,
        resolution: 'succeeded',
        evidence: '服务方工单 #123 确认',
        reason: '人工核对结果',
        externalTaskId: null,
        actorId: actor.id,
      }),
    );
    stub.set(() =>
      taskStatus(invId, 'SUCCEEDED', { output: { text: '核对查到的结果', artifacts: [] } }),
    );
    const eventsBefore = await db.runEvent.count({ where: { runId: ids.runId } });
    const before = await stateOf(db, ids);

    inject.finishFails = true;
    expect(await applyReconcile(deps, reconciliation.id)).toBe('skipped');
    // 查询确实发生，但没有任何写回：调用仍结果不明、节点状态不变、Run 仍待核对、冻结保持、核对仍 PENDING、没有新事件
    expect(stub.requests.filter((r) => r.method === 'GET')).toHaveLength(1);
    const s = await stateOf(db, ids);
    expect([s.inv!.status, s.node.status, s.run.status, s.hold.status]).toEqual([
      'UNKNOWN',
      before.node.status,
      'UNKNOWN_OUTCOME',
      'HELD',
    ]);
    expect(s.node.outputText).toBeNull();
    const rec = await db.invocationReconciliation.findUniqueOrThrow({
      where: { id: reconciliation.id },
    });
    expect([rec.status, rec.finishedAt]).toEqual(['PENDING', null]);
    expect(await db.runEvent.count({ where: { runId: ids.runId } })).toBe(eventsBefore);

    // 认领到期（模拟 Worker 中断后），重新认领并正常生效
    inject.finishFails = false;
    await db.invocationReconciliation.update({
      where: { id: reconciliation.id },
      data: { claimedUntil: new Date(Date.now() - 1000) },
    });
    expect(await applyReconcile(deps, reconciliation.id)).toBe('applied');
    const after = await stateOf(db, ids);
    expect([after.inv!.status, after.node.status, after.run.status]).toEqual([
      'SUCCEEDED',
      'SUCCEEDED',
      'SUCCEEDED',
    ]);
  });
});

describe('R3-A01 核对补投扫描：超过一批的积压', () => {
  it('101 条长时间 PENDING，前 100 条（最老的）都有近期投递：第 101 条仍被补投', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const owner = await db.user.create({
      data: { email: `u-${randomUUID()}@example.com`, passwordHash: 'x', nickname: 'u' },
    });
    await credits.openAccount(db, owner.id, 50_000);
    const actor = await admin();
    const base = Date.now() - 3 * 3_600_000;
    const recIds: string[] = [];
    for (let i = 0; i < 101; i++) {
      const ids = await acceptJob(db, a, { ownerId: owner.id });
      const node = await db.nodeRun.findUniqueOrThrow({
        where: { id: ids.nodeRunId },
        include: { assignment: true },
      });
      const invId = randomUUID();
      await db.agentInvocation.create({
        data: {
          id: invId,
          nodeRunId: node.id,
          agentId: node.assignment.agentId,
          agentVersionId: node.assignment.agentVersionId,
          idempotencyKey: invId,
          inputDigest: 'x',
          status: 'UNKNOWN',
          attemptCount: 1,
          externalTaskId: `task-${i}`,
          deadline: new Date(base),
        },
      });
      // 按创建时间排序：第 0～99 条最老，第 100 条最新（在 LIMIT 100 之外）
      const rec = await db.invocationReconciliation.create({
        data: {
          invocationId: invId,
          runId: ids.runId,
          resolution: 'succeeded',
          status: 'PENDING',
          evidence: '服务方工单确认',
          reason: '人工核对结果',
          externalTaskId: `task-${i}`,
          actorId: actor.id,
          createdAt: new Date(base + i * 1000),
        },
      });
      recIds.push(rec.id);
      if (i < 100)
        await db.outboxEvent.create({
          data: {
            topic: 'invocation-reconcile',
            payload: { kind: 'reconcile', reconciliationId: rec.id },
            dedupKey: `reconcile:${rec.id}:rec:recent`,
            status: 'SENT',
          },
        });
    }

    const report = await recoverOnce(deps);
    expect(report.reconciles).toBe(1);
    const enqueued = await db.outboxEvent.findMany({
      where: { topic: 'invocation-reconcile', dedupKey: { contains: ':rec:' } },
      select: { dedupKey: true },
    });
    const fresh = enqueued.filter((e) => !e.dedupKey.endsWith(':rec:recent'));
    expect(fresh.map((e) => e.dedupKey.split(':')[1])).toEqual([recIds[100]]);
  }, 120_000);
});
