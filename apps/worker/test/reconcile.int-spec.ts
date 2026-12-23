import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, reconciliations, resetDatabase, runs } from '@agent-studio/database';
import { ingestArtifacts } from '../src/execution/artifacts';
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

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
let stub: Awaited<ReturnType<typeof startStub>>;
let deps: ExecDeps;
let files: http.Server;
let fileBase: string;

beforeAll(async () => {
  stub = await startStub();
  deps = makeDeps(db, mkdtempSync(path.join(os.tmpdir(), 'worker-reconcile-')));
  files = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(PNG);
  });
  await new Promise<void>((r) => files.listen(0, '127.0.0.1', r));
  fileBase = `http://127.0.0.1:${(files.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await stub.close();
  files.closeAllConnections();
  await new Promise<void>((r) => files.close(() => r()));
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  stub.requests.length = 0;
});

const eventsOf = async (runId: string) =>
  (await db.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map((e) => e.type);
const admin = () =>
  db.user.create({
    data: {
      email: `admin-${randomUUID()}@example.com`,
      passwordHash: 'x',
      nickname: 'a',
      roles: ['USER', 'ADMIN'],
    },
  });

/** 异步服务受理后超过执行期限 → 调用 UNKNOWN、Run UNKNOWN_OUTCOME、冻结保持（13 的真实路径） */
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
  const s = await stateOf(db, ids);
  expect([s.inv!.status, s.run.status, s.hold.status]).toEqual([
    'UNKNOWN',
    'UNKNOWN_OUTCOME',
    'HELD',
  ]);
  return { ids, invId: inv.id };
}

const request = async (
  invocationId: string,
  resolution: 'succeeded' | 'failed',
  externalTaskId?: string,
) => {
  const actor = await admin();
  return db.$transaction((tx) =>
    reconciliations.requestReconcile(tx, {
      invocationId,
      resolution,
      evidence: '服务方工单 #123 确认',
      reason: '人工核对结果',
      externalTaskId: externalTaskId ?? null,
      actorId: actor.id,
    }),
  );
};

describe('18 DES-003 判定成功：向服务方查询一次', () => {
  it('查到成功：调用 SUCCEEDED、节点成功、Run 成功、任务待验收、冻结保持、占用释放；核对 APPLIED', async () => {
    const { ids, invId } = await unknownJob();
    const { reconciliation } = await request(invId, 'succeeded');
    expect(reconciliation).toMatchObject({ status: 'PENDING', externalTaskId: 'task_1' });
    expect(
      await db.outboxEvent.count({
        where: { topic: 'invocation-reconcile', dedupKey: `reconcile:${reconciliation.id}` },
      }),
    ).toBe(1);
    stub.set(() =>
      taskStatus(invId, 'SUCCEEDED', { output: { text: '核对查到的结果', artifacts: [] } }),
    );
    expect(await applyReconcile(deps, reconciliation.id)).toBe('applied');
    const s = await stateOf(db, ids);
    expect(s.inv!.status).toBe('SUCCEEDED');
    expect(s.node).toMatchObject({ status: 'SUCCEEDED', outputText: '核对查到的结果' });
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.job.status).toBe('REVIEWING');
    expect(s.hold.status).toBe('HELD');
    expect(s.lease!.status).toBe('RELEASED');
    // 查询用的是同一调用与外部任务号
    const get = stub.requests.filter((r) => r.method === 'GET').at(-1)!;
    expect(get.path).toContain('task_1');
    expect(
      await db.invocationReconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } }),
    ).toMatchObject({ status: 'APPLIED', rejectReason: null });
    expect(await eventsOf(ids.runId)).toEqual(
      expect.arrayContaining(['node.completed', 'run.succeeded', 'invocation.reconciled']),
    );
    // 重复投递：只处理一次
    expect(await applyReconcile(deps, reconciliation.id)).toBe('skipped');
  });

  it('仍在执行 / 服务方报告失败：核对 REJECTED（原因可见），调用保持 UNKNOWN；之后可以改判失败', async () => {
    const { ids, invId } = await unknownJob();
    const first = await request(invId, 'succeeded');
    stub.set(() => taskStatus(invId, 'RUNNING'));
    expect(await applyReconcile(deps, first.reconciliation.id)).toBe('rejected');
    expect(
      await db.invocationReconciliation.findUniqueOrThrow({
        where: { id: first.reconciliation.id },
      }),
    ).toMatchObject({ status: 'REJECTED', rejectReason: '服务方报告任务仍在执行，暂不能判定成功' });
    let s = await stateOf(db, ids);
    expect([s.inv!.status, s.run.status, s.hold.status]).toEqual([
      'UNKNOWN',
      'UNKNOWN_OUTCOME',
      'HELD',
    ]);

    const second = await request(invId, 'succeeded');
    stub.set(() =>
      taskStatus(invId, 'FAILED', { error: { code: 'X', message: '失败', retryable: false } }),
    );
    expect(await applyReconcile(deps, second.reconciliation.id)).toBe('rejected');
    expect(
      (
        await db.invocationReconciliation.findUniqueOrThrow({
          where: { id: second.reconciliation.id },
        })
      ).rejectReason,
    ).toBe('服务方报告任务失败');

    // 改判失败：同一事务内生效，Run 失败、任务失败、冻结全部释放
    const failed = await request(invId, 'failed');
    expect(failed.reconciliation.status).toBe('APPLIED');
    s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'FAILED', errorCode: 'RECONCILED_FAILED' });
    expect(s.node).toMatchObject({ status: 'FAILED', errorCode: 'RECONCILED_FAILED' });
    expect(s.run).toMatchObject({ status: 'FAILED', errorCode: 'RECONCILED_FAILED' });
    expect(s.job.status).toBe('FAILED');
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
    // 占用不提前释放：远端可能仍在执行，保留到安全过期后由恢复器释放
    expect(s.lease!.status).toBe('ACTIVE');
    // CR S-03：Worker 中断使租约过期转为待核对，但远端执行期限未到 → 恢复器不释放（判定失败 ≠ 远端已停止）
    await db.agentInvocation.update({
      where: { id: invId },
      data: { remoteEndAt: new Date(Date.now() + 10 * 60_000) },
    });
    await db.$executeRaw`UPDATE service_leases SET expires_at = now() - interval '1 minute' WHERE invocation_id = ${invId}`;
    await recoverOnce(deps);
    expect((await stateOf(db, ids)).lease!.status).toBe('EXPIRED_PENDING_RECONCILE');
    await recoverOnce(deps);
    expect((await stateOf(db, ids)).lease!.status).toBe('EXPIRED_PENDING_RECONCILE');
    // 安全过期（执行期限与远端最晚结束时刻 + 宽限）之后释放
    await db.agentInvocation.update({
      where: { id: invId },
      data: {
        deadline: new Date(Date.now() - 5 * 60_000),
        remoteEndAt: new Date(Date.now() - 5 * 60_000),
      },
    });
    await recoverOnce(deps);
    expect((await stateOf(db, ids)).lease!.status).toBe('RELEASED');
  });

  it('CR I-01：同一核对并发投递（恢复器补投与原任务同时执行）只向服务方查询一次；认领未到期时恢复器不补投', async () => {
    const { ids, invId } = await unknownJob();
    const r = await request(invId, 'succeeded');
    stub.set(() => ({
      ...taskStatus(invId, 'SUCCEEDED', { output: { text: '结果', artifacts: [] } }),
      delayMs: 300,
    }));
    const before = stub.requests.filter((x) => x.method === 'GET').length;
    const results = await Promise.all([
      applyReconcile(deps, r.reconciliation.id),
      applyReconcile(deps, r.reconciliation.id),
    ]);
    expect(results.sort()).toEqual(['applied', 'skipped']);
    expect(stub.requests.filter((x) => x.method === 'GET').length - before).toBe(1);
    expect((await stateOf(db, ids)).run.status).toBe('SUCCEEDED');

    // 认领中（Worker 正在查询）且已超过补投阈值：恢复器不补投；认领过期（Worker 中断）后补投并可重新认领
    const other = await unknownJob();
    const r2 = await request(other.invId, 'succeeded');
    const old = new Date(Date.now() - 3_600_000);
    await db.outboxEvent.updateMany({
      where: { dedupKey: `reconcile:${r2.reconciliation.id}` },
      data: { status: 'SENT', createdAt: old },
    });
    await db.invocationReconciliation.update({
      where: { id: r2.reconciliation.id },
      data: { createdAt: old },
    });
    expect(await reconciliations.claimReconcile(db, r2.reconciliation.id, randomUUID())).toBe(true);
    expect((await recoverOnce(deps)).reconciles).toBe(0);
    expect(await applyReconcile(deps, r2.reconciliation.id)).toBe('skipped');
    await db.invocationReconciliation.update({
      where: { id: r2.reconciliation.id },
      data: { claimedUntil: new Date(Date.now() - 1) },
    });
    expect((await recoverOnce(deps)).reconciles).toBe(1);
    stub.set(() =>
      taskStatus(other.invId, 'SUCCEEDED', { output: { text: '结果', artifacts: [] } }),
    );
    expect(await applyReconcile(deps, r2.reconciliation.id)).toBe('applied');
  });

  it('R2-S02：写回事务锁住核对行：期间认领到期，他人的重新认领等待本事务提交后失败；认领已过期时不能写回', async () => {
    const { ids, invId } = await unknownJob();
    const r = await request(invId, 'succeeded');
    const id = r.reconciliation.id;
    const token = randomUUID();
    expect(await reconciliations.claimReconcile(db, id, token)).toBe(true);
    await db.$executeRaw`UPDATE invocation_reconciliations SET claimed_until = clock_timestamp() + interval '600 milliseconds' WHERE id = ${id}::uuid`;
    let takeover: Promise<boolean> | undefined;
    await db.$transaction(
      async (tx) => {
        const run = (await runs.lockRun(tx, ids.runId))!;
        expect(await reconciliations.lockClaim(tx, id, token)).toBe(true);
        // 写回进行中认领到期，另一个 Worker 尝试重新认领：被核对行锁阻塞
        await new Promise((res) => setTimeout(res, 900));
        takeover = reconciliations.claimReconcile(db, id, randomUUID());
        await new Promise((res) => setTimeout(res, 200));
        expect(run.status).toBe('UNKNOWN_OUTCOME');
        expect(await reconciliations.finishReconcile(tx, id, { status: 'APPLIED' }, token)).toBe(
          true,
        );
      },
      { timeout: 10_000 },
    );
    expect(await takeover).toBe(false);
    expect((await db.invocationReconciliation.findUniqueOrThrow({ where: { id } })).status).toBe(
      'APPLIED',
    );

    // 认领已过期（Worker 查询太久）：锁内复核失败，不写回
    const other = await unknownJob();
    const r2 = await request(other.invId, 'succeeded');
    const t2 = randomUUID();
    expect(await reconciliations.claimReconcile(db, r2.reconciliation.id, t2)).toBe(true);
    await db.invocationReconciliation.update({
      where: { id: r2.reconciliation.id },
      data: { claimedUntil: new Date(Date.now() - 1000) },
    });
    expect(
      await db.$transaction(async (tx) => {
        await runs.lockRun(tx, other.ids.runId);
        return reconciliations.lockClaim(tx, r2.reconciliation.id, t2);
      }),
    ).toBe(false);
  });

  it('CR I-01：认领过期后被他人重新认领，原认领者的结论不写回', async () => {
    const { invId } = await unknownJob();
    const r = await request(invId, 'succeeded');
    stub.set(() => ({ ...taskStatus(invId, 'RUNNING'), delayMs: 300 }));
    const first = applyReconcile(deps, r.reconciliation.id);
    await new Promise((res) => setTimeout(res, 100));
    // 模拟第一个 Worker 认领过期、第二个 Worker 重新认领
    await db.invocationReconciliation.update({
      where: { id: r.reconciliation.id },
      data: { claimedUntil: new Date(Date.now() - 1) },
    });
    expect(await reconciliations.claimReconcile(db, r.reconciliation.id, randomUUID())).toBe(true);
    expect(await first).toBe('skipped');
    expect(
      (await db.invocationReconciliation.findUniqueOrThrow({ where: { id: r.reconciliation.id } }))
        .status,
    ).toBe('PENDING');
  });

  it('已生效或进行中的核对再次提交被拒绝；调用已不是结果不明时拒绝', async () => {
    const { ids, invId } = await unknownJob();
    const pending = await request(invId, 'succeeded');
    await expect(request(invId, 'failed')).rejects.toMatchObject({ code: 'CONFLICT' });
    stub.set(() => taskStatus(invId, 'SUCCEEDED', { output: { text: '结果', artifacts: [] } }));
    expect(await applyReconcile(deps, pending.reconciliation.id)).toBe('applied');
    await expect(request(invId, 'succeeded')).rejects.toMatchObject({ code: 'CONFLICT' });
    // 另一个已终态的调用
    const other = await unknownJob();
    await request(other.invId, 'failed');
    await expect(request(other.invId, 'failed')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await stateOf(db, ids)).run.status).toBe('SUCCEEDED');
  });

  it('调用没有外部任务号时判定成功需要提供；提供的任务号用于查询', async () => {
    const { ids, invId } = await unknownJob();
    await db.agentInvocation.update({ where: { id: invId }, data: { externalTaskId: null } });
    await expect(request(invId, 'succeeded')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const r = await request(invId, 'succeeded', 'task_from_admin');
    stub.set(() =>
      taskStatus(invId, 'SUCCEEDED', {
        externalTaskId: 'task_from_admin',
        output: { text: '结果', artifacts: [] },
      }),
    );
    expect(await applyReconcile(deps, r.reconciliation.id)).toBe('applied');
    const get = stub.requests.filter((x) => x.method === 'GET').at(-1)!;
    expect(get.path).toContain('task_from_admin');
    expect((await stateOf(db, ids)).run.status).toBe('SUCCEEDED');
  });

  it('查到的结果带产物：产物入库（单服务任务结果不明也放行），入库完成后 Run 成功', async () => {
    const { ids, invId } = await unknownJob();
    const r = await request(invId, 'succeeded');
    stub.set(() =>
      taskStatus(invId, 'SUCCEEDED', {
        output: {
          text: '带图',
          artifacts: [
            { type: 'image', mimeType: 'image/png', url: `${fileBase}/cat.png`, name: 'cat.png' },
          ],
        },
      }),
    );
    expect(await applyReconcile(deps, r.reconciliation.id)).toBe('applied');
    let s = await stateOf(db, ids);
    expect([s.inv!.status, s.node.status, s.run.status]).toEqual([
      'SUCCEEDED',
      'WAITING_EXTERNAL',
      'UNKNOWN_OUTCOME',
    ]);
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('succeeded');
    s = await stateOf(db, ids);
    expect([s.node.status, s.run.status, s.job.status]).toEqual([
      'SUCCEEDED',
      'SUCCEEDED',
      'REVIEWING',
    ]);
    expect(
      (await db.artifact.findFirstOrThrow({ where: { nodeRunId: ids.nodeRunId } })).scanStatus,
    ).toBe('CLEAN');
  });

  it('长时间仍 PENDING（队列任务丢失）：恢复器补投查询；近期已投递时不补', async () => {
    const { invId } = await unknownJob();
    const r = await request(invId, 'succeeded');
    await db.outboxEvent.updateMany({
      where: { dedupKey: `reconcile:${r.reconciliation.id}` },
      data: { status: 'SENT', createdAt: new Date(Date.now() - 3_600_000) },
    });
    await db.invocationReconciliation.update({
      where: { id: r.reconciliation.id },
      data: { createdAt: new Date(Date.now() - 3_600_000) },
    });
    expect((await recoverOnce(deps)).reconciles).toBe(1);
    expect((await recoverOnce(deps)).reconciles).toBe(0);
  });
});

describe('18 DES-003 因取消转入结果不明：核对后按取消收尾', () => {
  /**
   * 真实路径（CR S-01）：异步调用已受理 → 用户请求取消（RUNNING/WAITING_EXTERNAL → CANCEL_REQUESTED，与 API 相同）
   * → 轮询超过执行期限 → 调用 UNKNOWN、Run UNKNOWN_OUTCOME，Run 错误码是原始错误 AGENT_TIMEOUT（不是 CANCEL_OUTCOME_UNKNOWN）
   */
  async function cancelUnknown() {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    stub.set((req) => (req.method === 'POST' ? asyncAccepted(req) : taskStatus('x', 'RUNNING')));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
    await db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, ids.runId))!;
      expect(
        await runs.transition(tx, 'run', run.id, 'CANCEL_REQUESTED', {
          cancelRequestedAt: new Date(),
        }),
      ).toBe(true);
    });
    const inv = (await stateOf(db, ids)).inv!;
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: { deadline: new Date(Date.now() - 1) },
    });
    expect(await pollInvocation(deps, inv.id, 1)).toBe('unknown');
    const s = await stateOf(db, ids);
    expect(s.run).toMatchObject({ status: 'UNKNOWN_OUTCOME', errorCode: 'AGENT_TIMEOUT' });
    expect(s.hold.status).toBe('HELD');
    return { ids, invId: inv.id };
  }

  it('判定失败：Run 取消、任务取消、冻结全部释放', async () => {
    const { ids, invId } = await cancelUnknown();
    await request(invId, 'failed');
    const s = await stateOf(db, ids);
    expect([s.inv!.status, s.node.status, s.run.status, s.job.status]).toEqual([
      'FAILED',
      'FAILED',
      'CANCELLED',
      'CANCELLED',
    ]);
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
    expect(await eventsOf(ids.runId)).toContain('run.cancelled');
  });

  it('查到成功：结果保留为记录、产物不入库，节点不计入交付，Run 按取消收尾、不计费（与已请求取消一致）', async () => {
    const { ids, invId } = await cancelUnknown();
    const r = await request(invId, 'succeeded');
    stub.set(() =>
      taskStatus(invId, 'SUCCEEDED', {
        output: {
          text: '取消前已完成',
          artifacts: [{ type: 'image', mimeType: 'image/png', url: `${fileBase}/cat.png` }],
        },
      }),
    );
    expect(await applyReconcile(deps, r.reconciliation.id)).toBe('applied');
    const s = await stateOf(db, ids);
    expect([s.inv!.status, s.node.status, s.run.status, s.job.status]).toEqual([
      'SUCCEEDED',
      'CANCELLED',
      'CANCELLED',
      'CANCELLED',
    ]);
    expect(s.node).toMatchObject({ outputText: '取消前已完成', errorCode: 'RESULT_AFTER_CANCEL' });
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
    expect(await db.artifact.count({ where: { nodeRunId: ids.nodeRunId } })).toBe(0);
  });

  it('排队或等待重试时直接取消、此前尝试可能已执行：转结果不明时补记取消时刻，核对按取消收尾', async () => {
    const { ids, invId } = await unknownJob();
    // 构造：调用等待重试且可能已执行，Run 等待重试（13 cancelRun 的 B-01 路径）
    await db.agentInvocation.update({
      where: { id: invId },
      data: { status: 'RETRY_WAIT', mayHaveExecuted: true, nextRetryAt: new Date() },
    });
    await db.run.update({
      where: { id: ids.runId },
      data: { status: 'RETRY_WAIT', errorCode: null },
    });
    await db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, ids.runId))!;
      expect(await runs.cancelRun(tx, run)).toBe('UNKNOWN_OUTCOME');
    });
    let s = await stateOf(db, ids);
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.run.cancelRequestedAt).not.toBeNull();
    await request(invId, 'failed');
    s = await stateOf(db, ids);
    expect([s.run.status, s.job.status, s.hold.status]).toEqual([
      'CANCELLED',
      'CANCELLED',
      'RELEASED',
    ]);
  });
});

describe('18 R3-S01 升级兼容：历史记录的取消来源（迁移 20261228100000_cancel_origin_backfill）', () => {
  const MIGRATION = path.resolve(
    import.meta.dirname,
    '../../../packages/database/prisma/migrations/20261228100000_cancel_origin_backfill/migration.sql',
  );
  /** 在测试库上重放迁移（模拟升级时对存量数据执行） */
  async function runBackfill() {
    const sql = readFileSync(MIGRATION, 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');
    for (const stmt of sql
      .split(';')
      .map((x) => x.trim())
      .filter(Boolean))
      await db.$executeRawUnsafe(stmt);
  }
  /** 旧版留下的结果不明 Run：错误码 CANCEL_OUTCOME_UNKNOWN、没有取消时刻 */
  async function legacy(message: string) {
    const u = await unknownJob();
    await db.run.update({
      where: { id: u.ids.runId },
      data: { errorCode: 'CANCEL_OUTCOME_UNKNOWN', errorMessage: message, cancelRequestedAt: null },
    });
    return u;
  }
  const succeed = async (invId: string) => {
    const r = await request(invId, 'succeeded');
    stub.set(() =>
      taskStatus(invId, 'SUCCEEDED', { output: { text: '查到的结果', artifacts: [] } }),
    );
    expect(await applyReconcile(deps, r.reconciliation.id)).toBe('applied');
  };

  it('旧版直接取消（已取消…）：迁移补记取消时刻，核对成功后按取消收尾、不计费', async () => {
    const { ids, invId } = await legacy('已取消，但此前的尝试可能已被服务方执行，结果待核对');
    await runBackfill();
    expect((await stateOf(db, ids)).run.cancelRequestedAt).not.toBeNull();
    await succeed(invId);
    const s = await stateOf(db, ids);
    expect([s.node.status, s.run.status, s.job.status]).toEqual([
      'CANCELLED',
      'CANCELLED',
      'CANCELLED',
    ]);
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
  });

  it('旧版工作流停止（工作流已停止…，非用户取消）：迁移改为独立错误码，核对成功后正常交付待验收', async () => {
    const { ids, invId } = await legacy('工作流已停止，但此前的尝试可能已被服务方执行，结果待核对');
    await runBackfill();
    expect((await stateOf(db, ids)).run).toMatchObject({
      errorCode: 'WORKFLOW_OUTCOME_UNKNOWN',
      cancelRequestedAt: null,
    });
    await succeed(invId);
    const s = await stateOf(db, ids);
    expect([s.node.status, s.run.status, s.job.status]).toEqual([
      'SUCCEEDED',
      'SUCCEEDED',
      'REVIEWING',
    ]);
    expect(s.hold.status).toBe('HELD');
  });

  it('来源无法判断的旧记录：按取消处理（宁可少收，不可错收）；迁移可重复执行', async () => {
    const { ids, invId } = await legacy('其他历史说明');
    const before = (await stateOf(db, ids)).run.updatedAt;
    await runBackfill();
    // 回填为转入结果不明时的更新时间（不是迁移执行时刻）
    expect((await stateOf(db, ids)).run.cancelRequestedAt).toEqual(before);
    await runBackfill();
    expect((await stateOf(db, ids)).run.cancelRequestedAt).toEqual(before);
    await succeed(invId);
    const s = await stateOf(db, ids);
    expect([s.run.status, s.job.status]).toEqual(['CANCELLED', 'CANCELLED']);
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
  });
});
