import { mkdtempSync } from 'node:fs';
import { Writable } from 'node:stream';
import pino from 'pino';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, credits, resetDatabase, runs } from '@agent-studio/database';
import { takeoverLease } from '@agent-studio/service-governance';
import type { ExecDeps } from '../src/execution/deps';
import { dispatchNode, failBeforeSend, LEASE_TTL_MS, loadNode } from '../src/execution/dispatch';
import { alignRetryToken, recoverOnce } from '../src/execution/recovery';
import { pollInvocation } from '../src/execution/status';
import {
  acceptJob,
  asyncAccepted,
  makeDeps,
  publishAgent,
  startStub,
  stateOf,
  syncOk,
  taskStatus,
} from './exec-fixtures';

/** 13 Codex CR 第 1 轮回归：不确定性跨尝试保留、条件认领、写回 fencing、退避、附件地址稳定。 */
const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
let stub: Awaited<ReturnType<typeof startStub>>;
let deps: ExecDeps;
beforeAll(async () => {
  stub = await startStub();
  deps = makeDeps(db, mkdtempSync(path.join(os.tmpdir(), 'worker-storage-')));
});
afterAll(async () => {
  await stub.close();
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  stub.requests.length = 0;
});

const postsOf = () => stub.requests.filter((r) => r.method === 'POST');
const firstInv = () => String(postsOf()[0]!.body!.invocationId);
const due = (invocationId: string) =>
  db.agentInvocation.update({
    where: { id: invocationId },
    data: { nextRetryAt: new Date(Date.now() - 1000) },
  });

async function withAttachment(a: Awaited<ReturnType<typeof publishAgent>>) {
  const owner = await db.user.create({
    data: { email: `o-${Date.now()}-${Math.random()}@x.com`, passwordHash: 'x', nickname: 'o' },
  });
  await credits.openAccount(db, owner.id, 1000);
  const att = await db.attachment.create({
    data: {
      ownerId: owner.id,
      storageKey: `k/a-${Date.now()}`,
      filename: 'a.txt',
      contentType: 'text/plain',
      size: 3,
      sha256: 'x',
    },
  });
  return acceptJob(db, a, {
    ownerId: owner.id,
    attachmentIds: [att.id],
    confirmedAttachmentIds: [att.id],
  });
}

describe('13 CR 结果不明的跨尝试保留（REQ-008）', () => {
  it('可能已执行的 503 重试后再遇 401：不按确定失败退款，进入 UNKNOWN_OUTCOME 且冻结保持', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    let n = 0;
    stub.set(() => (++n === 1 ? { status: 503, json: {} } : { status: 401, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    let s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'RETRY_WAIT', mayHaveExecuted: true });
    await due(s.inv!.id);
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('unknown');
    s = await stateOf(db, ids);
    expect(s.inv!.status).toBe('UNKNOWN');
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.hold.status).toBe('HELD');
  });

  it('可能已执行后到期：重试派发不再发送，转为结果不明而不是失败退款', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 503, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv = (await stateOf(db, ids)).inv!;
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: { deadline: new Date(Date.now() - 1), nextRetryAt: new Date(Date.now() - 1) },
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('unknown');
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.hold.status).toBe('HELD');
    expect(postsOf()).toHaveLength(1);
  });
});

describe('13 CR 第 2 轮：取消不释放可能已执行的冻结（B-01）', () => {
  it('429 进入等待重试后用户取消：转为结果不明、冻结保持，之后不再调用', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 429, headers: { 'retry-after': '0' }, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const end = await db.$transaction(async (tx) =>
      runs.cancelRun(tx, (await runs.lockRun(tx, ids.runId))!),
    );
    expect(end).toBe('UNKNOWN_OUTCOME');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.inv).toMatchObject({ status: 'UNKNOWN', errorCode: 'CANCEL_OUTCOME_UNKNOWN' });
    expect(s.hold.status).toBe('HELD');
    expect(postsOf()).toHaveLength(1);
  });
});

describe('13 CR 第 3 轮：取消保护、占用保留与安全过期（N-01、N-02、N-03）', () => {
  const cancel = (runId: string) =>
    db.$transaction(async (tx) => runs.cancelRun(tx, (await runs.lockRun(tx, runId))!));
  const pastSafeExpiry = (invocationId: string) =>
    Promise.all([
      db.agentInvocation.update({
        where: { id: invocationId },
        data: {
          deadline: new Date(Date.now() - 120_000),
          remoteEndAt: new Date(Date.now() - 120_000),
        },
      }),
      db.serviceLease.update({
        where: { invocationId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      }),
    ]);

  it('N-01：有在途调用或已结果不明时，过时的取消不收尾、不释放冻结', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set((req) => syncOk(req));
    await db.agentInvocation.create({
      data: {
        nodeRunId: ids.nodeRunId,
        agentId: a.agentId,
        agentVersionId: a.versionId,
        idempotencyKey: `k-${Date.now()}`,
        inputDigest: 'x',
        deadline: new Date(Date.now() + 60_000),
        status: 'SENT',
        attemptCount: 1,
      },
    });
    await db.run.update({ where: { id: ids.runId }, data: { status: 'RUNNING' } });
    await db.run.update({ where: { id: ids.runId }, data: { status: 'CANCEL_REQUESTED' } });
    // 请求在途：不能收尾
    expect(await cancel(ids.runId)).toBeNull();
    let s = await stateOf(db, ids);
    expect(s.run.status).toBe('CANCEL_REQUESTED');
    expect(s.hold.status).toBe('HELD');
    // 已结果不明的 Run：取消不会把它变成 CANCELLED（那是 18 核对的事）
    await db.agentInvocation.update({ where: { id: s.inv!.id }, data: { status: 'UNKNOWN' } });
    await db.run.update({ where: { id: ids.runId }, data: { status: 'UNKNOWN_OUTCOME' } });
    expect(await cancel(ids.runId)).toBeNull();
    const report = await recoverOnce(deps);
    expect(report.cancelled).toBe(0);
    s = await stateOf(db, ids);
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.hold.status).toBe('HELD');
  });

  it('N-02：并发 1 的服务 503 后等待重试仍占名额；取消转结果不明后继续占用，安全过期后才放给其他任务', async () => {
    const a = await publishAgent(db, stub.base, { maxConcurrency: 1 });
    const first = await acceptJob(db, a);
    const second = await acceptJob(db, a);
    stub.set((req) => (postsOf().length === 1 ? { status: 503, json: {} } : syncOk(req)));
    expect(await dispatchNode(deps, first.nodeRunId)).toBe('retry');
    expect(await dispatchNode(deps, second.nodeRunId)).toBe('saturated');
    expect(await cancel(first.runId)).toBe('UNKNOWN_OUTCOME');
    expect(await dispatchNode(deps, second.nodeRunId)).toBe('saturated');
    await recoverOnce(deps);
    expect((await stateOf(db, first)).lease!.status).not.toBe('RELEASED');
    // 远端最晚结束时刻 + 宽限之后才释放
    await pastSafeExpiry((await stateOf(db, first)).inv!.id);
    await recoverOnce(deps);
    expect((await stateOf(db, first)).lease!.status).toBe('RELEASED');
    expect((await stateOf(db, first)).hold.status).toBe('HELD');
    expect(await dispatchNode(deps, second.nodeRunId)).toBe('succeeded');
  });

  it('N-02：接管占用后、发出前 Worker 中断：恢复器不释放，对齐 token 后由下次派发接管', async () => {
    const a = await publishAgent(db, stub.base, { maxConcurrency: 1 });
    const ids = await acceptJob(db, a);
    stub.set((req) => (postsOf().length === 1 ? { status: 503, json: {} } : syncOk(req)));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv = (await stateOf(db, ids)).inv!;
    // 模拟中断的 Worker：已接管（换了新 token）但没写 SENT，之后租约过期
    const taken = await takeoverLease(db, {
      invocationId: inv.id,
      agentId: a.agentId,
      agentVersionId: a.versionId,
      ttlMs: 60_000,
      expectedToken: inv.leaseFence!,
    });
    expect(taken).not.toBeNull();
    await db.serviceLease.update({
      where: { invocationId: inv.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await recoverOnce(deps);
    let s = await stateOf(db, ids);
    expect(s.lease!.status).toBe('EXPIRED_PENDING_RECONCILE');
    expect(s.inv!.leaseFence).toBe(taken!.fencingToken);
    // 其他任务仍拿不到名额
    const other = await acceptJob(db, a);
    expect(await dispatchNode(deps, other.nodeRunId)).toBe('saturated');
    await due(inv.id);
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    s = await stateOf(db, ids);
    expect(s.lease!.status).toBe('RELEASED');
    expect(postsOf().filter((r) => r.body!.invocationId === inv.id)).toHaveLength(2);
  });

  it('S-02：读到取消前快照的迟到派发，在 Run 锁内发现已取消，不创建调用记录', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set((req) => syncOk(req));
    const stale = await loadNode(deps, ids.nodeRunId);
    expect(stale!.run.status).toBe('QUEUED');
    expect(await cancel(ids.runId)).toBe('CANCELLED');
    // 派发读到的是取消提交之前的节点快照
    const staleDb = new Proxy(db, {
      get(target, prop, recv) {
        if (prop === 'nodeRun') return { ...target.nodeRun, findUnique: async () => stale };
        return Reflect.get(target, prop, recv);
      },
    });
    expect(await dispatchNode({ ...deps, db: staleDb }, ids.nodeRunId)).toBe('skipped');
    expect(await db.agentInvocation.count({ where: { nodeRunId: ids.nodeRunId } })).toBe(0);
    expect(postsOf()).toHaveLength(0);
  });

  it('N-03：安全过期按最后一次发送推进，而不是首次执行期限', async () => {
    const a = await publishAgent(db, stub.base, { timeoutSeconds: 120 });
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 503, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv = (await stateOf(db, ids)).inv!;
    const firstEnd = inv.remoteEndAt!.getTime();
    expect(firstEnd).toBeGreaterThan(Date.now() + 110_000);
    // 模拟首次发送发生在很久以前：首次期限早已过半，第二次发送时远端最晚结束随之后移
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: {
        remoteEndAt: new Date(Date.now() - 1000),
        deadline: new Date(Date.now() + 5_000),
        nextRetryAt: new Date(Date.now() - 1),
      },
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const s = await stateOf(db, ids);
    expect(s.inv!.remoteEndAt!.getTime()).toBeGreaterThan(Date.now() + 110_000);
    // 占用保留到最后一次发送的远端最晚结束 + 宽限，远晚于首次执行期限
    expect(s.lease!.expiresAt.getTime()).toBeGreaterThanOrEqual(
      s.inv!.remoteEndAt!.getTime() + 59_000,
    );
  });
});

describe('13 CR 第 4 轮：恢复器竞态与孤立占用（R4-01、R4-02、R4-06）', () => {
  it('R4-01：旧批次的 token 不会覆盖新一轮重试接管后的 token', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 503, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv1 = (await stateOf(db, ids)).inv!;
    const oldToken = inv1.leaseFence!;
    // 恢复器批次读到的是旧 token；随后新一轮派发接管并再次 503 进入等待重试（token 前进）
    await due(inv1.id);
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv2 = (await stateOf(db, ids)).inv!;
    expect(inv2.leaseFence! > oldToken).toBe(true);
    // 旧批次处理：拿旧快照与旧 token 对齐，必须什么都不做
    expect(await alignRetryToken(db, inv1, oldToken)).toBe(false);
    expect(await alignRetryToken(db, inv2, oldToken)).toBe(false);
    expect((await stateOf(db, ids)).inv!.leaseFence).toBe(inv2.leaseFence);
  });

  it('R4-02：没有关联调用的待核对占用会被释放（含非 UUID 的 invocationId），只按实际释放计数', async () => {
    const a = await publishAgent(db, stub.base, { maxConcurrency: 1 });
    for (const invocationId of [crypto.randomUUID(), 'legacy-orphan']) {
      await db.serviceLease.create({
        data: {
          invocationId,
          agentId: a.agentId,
          agentVersionId: a.versionId,
          fencingToken: BigInt(Date.now()) + BigInt(invocationId.length),
          status: 'EXPIRED_PENDING_RECONCILE',
          expiresAt: new Date(Date.now() - 1000),
        },
      });
    }
    const report = await recoverOnce(deps);
    expect(report.released).toBe(2);
    expect(await db.serviceLease.count({ where: { status: { not: 'RELEASED' } } })).toBe(0);
    // 名额已放开
    const ids = await acceptJob(db, a);
    stub.set((req) => syncOk(req));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
  });
});

describe('13 CR 第 2 轮：凭据告警（I-05）', () => {
  const capture = () => {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk, _e, cb) {
        lines.push(JSON.parse(String(chunk)));
        cb();
      },
    });
    return { lines, logger: pino({ level: 'warn' }, stream) };
  };

  it('同步调用 401：写结构化凭据告警日志（不含凭据）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    const { lines, logger } = capture();
    stub.set(() => ({ status: 401, json: {} }));
    expect(await dispatchNode({ ...deps, logger }, ids.nodeRunId)).toBe('failed');
    const alert = lines.find((l) => l.alert === 'AGENT_CREDENTIAL_REJECTED');
    expect(alert).toMatchObject({
      agentId: a.agentId,
      phase: 'invoke',
      errorCode: 'AGENT_AUTH_FAILED',
    });
    expect(JSON.stringify(lines)).not.toMatch(/authorization|bearer/i);
  });

  it('异步状态查询 403：同样写凭据告警，任务转结果不明', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    stub.set((req) => (req.method === 'POST' ? asyncAccepted(req) : { status: 403, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
    const { lines, logger } = capture();
    const inv = (await stateOf(db, ids)).inv!;
    expect(await pollInvocation({ ...deps, logger }, inv.id, 1)).toBe('unknown');
    expect(lines.find((l) => l.alert === 'AGENT_CREDENTIAL_REJECTED')).toMatchObject({
      phase: 'status',
      invocationId: inv.id,
    });
  });
});

describe('13 CR 条件认领与退避', () => {
  it('退避未到的重复投递直接跳过，不提前消耗尝试次数', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 429, headers: { 'retry-after': '30' }, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    const s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'RETRY_WAIT', attemptCount: 1 });
    expect(postsOf()).toHaveLength(1);
  });

  it('Retry-After: 1 时立即到达的重复投递不提前发送，按剩余时间重新排队（第 2 轮 I-01）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 429, headers: { 'retry-after': '1' }, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    expect(postsOf()).toHaveLength(1);
    const invId = (
      await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodeRunId } })
    ).id;
    const requeued = await db.outboxEvent.findMany({
      where: { dedupKey: { startsWith: `dispatch:${ids.nodeRunId}:i${invId}:a2:at` } },
    });
    expect(requeued).toHaveLength(1);
    expect(requeued[0]!.delayMs).toBeGreaterThan(0);
    expect(requeued[0]!.delayMs).toBeLessThanOrEqual(1000);
  });

  it('过期的派发失败分支：调用已被其他投递推进到 SENT 时什么都不做', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(async (req) => {
      // 另一投递读取到的还是首次发送前的快照
      return syncOk(req);
    });
    await db.agentInvocation.create({
      data: {
        nodeRunId: ids.nodeRunId,
        agentId: a.agentId,
        agentVersionId: a.versionId,
        idempotencyKey: `k-${Date.now()}`,
        inputDigest: 'x',
        deadline: new Date(Date.now() + 60_000),
      },
    });
    const stale = await loadNode(deps, ids.nodeRunId);
    // 模拟另一 Worker 已认领并发出请求
    await db.run.update({ where: { id: ids.runId }, data: { status: 'RUNNING' } });
    await db.agentInvocation.update({
      where: { nodeRunId: ids.nodeRunId },
      data: { status: 'SENT', attemptCount: 1 },
    });
    const r = await failBeforeSend(
      deps,
      stale!,
      stale!.invocation!,
      'AGENT_SATURATED',
      '服务持续满载，等待超时',
    );
    expect(r).toBe('skipped');
    const s = await stateOf(db, ids);
    expect(s.inv!.status).toBe('SENT');
    expect(s.run.status).toBe('RUNNING');
    expect(s.hold.status).toBe('HELD');
  });

  it('附件签名准备失败：请求未发出，确定失败并释放冻结（不是结果不明）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await withAttachment(a);
    stub.set((req) => syncOk(req));
    const noKey: ExecDeps = { ...deps, attachmentKey: null };
    expect(await dispatchNode(noKey, ids.nodeRunId)).toBe('failed');
    const s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'FAILED', errorCode: 'ATTACHMENT_UNAVAILABLE' });
    expect(s.run.status).toBe('FAILED');
    expect(s.hold.status).toBe('RELEASED');
    expect(postsOf()).toHaveLength(0);
  });
});

describe('13 CR 同键重放的请求稳定性与租约', () => {
  it('重试时附件读取地址与首次完全相同（服务方按请求摘要的同键幂等不冲突）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await withAttachment(a);
    let n = 0;
    stub.set((req) => (++n === 1 ? { status: 503, json: {} } : syncOk(req)));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    await new Promise((r) => setTimeout(r, 1100));
    await due((await stateOf(db, ids)).inv!.id);
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    const [p1, p2] = postsOf();
    expect(p1!.body!.attachments).toEqual(p2!.body!.attachments);
  });

  it('满载等待不消耗附件地址有效期：签发时刻锚定首次实际发送（第 2 轮 I-04）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await withAttachment(a);
    let n = 0;
    stub.set((req) => (++n === 1 ? { status: 503, json: {} } : syncOk(req)));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv = (await stateOf(db, ids)).inv!;
    const first = await db.invocationAttempt.findFirstOrThrow({
      where: { invocationId: inv.id, attemptNo: 1 },
    });
    const exp = Number(
      new URL(
        String((postsOf()[0]!.body!.attachments as { url: string }[])[0]!.url),
      ).searchParams.get('exp'),
    );
    expect(exp).toBe(Math.floor((first.startedAt.getTime() + 15 * 60_000) / 1000));
  });

  it('原附件地址即将过期且此前可能已执行：不换地址重放，转为结果不明（第 2 轮 I-04）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await withAttachment(a);
    stub.set(() => ({ status: 503, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv = (await stateOf(db, ids)).inv!;
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: { attachmentsSignedAt: new Date(Date.now() - 15 * 60_000) },
    });
    await due(inv.id);
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('unknown');
    const s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'UNKNOWN', errorCode: 'ATTACHMENT_URL_EXPIRED' });
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.hold.status).toBe('HELD');
    expect(postsOf()).toHaveLength(1);
  });

  it('确定未执行时重新签发后，之后的重试沿用新地址（第 3 轮 N-06）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await withAttachment(a);
    let n = 0;
    stub.set((req) => (++n <= 2 ? { status: 503, json: {} } : syncOk(req)));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv = (await stateOf(db, ids)).inv!;
    // 首个地址已不够用、此前确定未执行（如连接失败）：允许重新签发
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: {
        mayHaveExecuted: false,
        attachmentsSignedAt: new Date(Date.now() - 15 * 60_000),
        nextRetryAt: new Date(Date.now() - 1),
      },
    });
    // 地址按秒签发：隔开 1 秒，重新签发的地址才与首次不同
    await new Promise((r) => setTimeout(r, 1100));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const signedAt = (await stateOf(db, ids)).inv!.attachmentsSignedAt!;
    expect(signedAt.getTime()).toBeGreaterThan(Date.now() - 10_000);
    await due(inv.id);
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    const urls = postsOf().map((p) => JSON.stringify(p.body!.attachments));
    expect(urls[1]).not.toBe(urls[0]);
    expect(urls[2]).toBe(urls[1]);
  });

  it('Worker 存活租约短于执行期限：在途时租约约 1 分钟、执行期限按服务超时', async () => {
    const a = await publishAgent(db, stub.base, { timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    let seen: { lease: Date; deadline: Date } | null = null;
    stub.set(async (req) => {
      const lease = await db.serviceLease.findFirstOrThrow({ where: { status: 'ACTIVE' } });
      const inv = await db.agentInvocation.findUniqueOrThrow({
        where: { nodeRunId: ids.nodeRunId },
      });
      seen = { lease: lease.expiresAt, deadline: inv.deadline };
      return syncOk(req);
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    expect(seen!.lease.getTime() - Date.now()).toBeLessThanOrEqual(LEASE_TTL_MS);
    expect(seen!.deadline.getTime() - seen!.lease.getTime()).toBeGreaterThan(8 * 60_000);
  });
});

describe('13 CR 异步轮询写回 fencing', () => {
  it('查询在途时调用已被判为结果不明：迟到的成功只记录为观测，不结束待核对任务', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    stub.set(async (req) => {
      if (req.method === 'POST') return asyncAccepted(req);
      // 查询在途：恢复器把调用判为结果不明
      await db.agentInvocation.update({
        where: { nodeRunId: ids.nodeRunId },
        data: { status: 'UNKNOWN' },
      });
      await db.run.update({ where: { id: ids.runId }, data: { status: 'UNKNOWN_OUTCOME' } });
      return taskStatus(firstInv(), 'SUCCEEDED', { output: { text: '迟到', artifacts: [] } });
    });
    await dispatchNode(deps, ids.nodeRunId);
    const inv = (await stateOf(db, ids)).inv!;
    expect(await pollInvocation(deps, inv.id, 1)).toBe('late');
    const s = await stateOf(db, ids);
    expect(s.inv!.status).toBe('UNKNOWN');
    expect(s.inv!.lateResult).toMatchObject({ kind: 'succeeded' });
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.hold.status).toBe('HELD');
  });

  it('积压的查询被认领后，恢复器不会把在途查询判为丢失而补投', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    let repolled = -1;
    stub.set(async (req) => {
      if (req.method === 'POST') return asyncAccepted(req);
      repolled = (await recoverOnce(deps)).repolled;
      return taskStatus(firstInv(), 'RUNNING');
    });
    await dispatchNode(deps, ids.nodeRunId);
    const inv = (await stateOf(db, ids)).inv!;
    // 队列积压：排期早已到期
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: { nextPollAt: new Date(Date.now() - 5 * 60_000) },
    });
    expect(await pollInvocation(deps, inv.id, 1)).toBe('running');
    expect(repolled).toBe(0);
  });
});
