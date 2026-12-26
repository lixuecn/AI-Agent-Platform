import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, resetDatabase, runs } from '@agent-studio/database';
import { dispatchNode } from '../src/execution/dispatch';
import type { ExecDeps } from '../src/execution/deps';
import { recoverOnce } from '../src/execution/recovery';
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
  TOKEN,
} from './exec-fixtures';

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

const eventsOf = async (runId: string) =>
  (await db.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map((e) => e.type);
const balanceOf = (userId: string) =>
  db.creditAccount.findUniqueOrThrow({
    where: { userId },
    select: { available: true, held: true },
  });
const postsOf = () => stub.requests.filter((r) => r.method === 'POST');
/** 首次受理请求中的 invocationId（状态响应必须回显） */
const firstInv = () => String(postsOf()[0]!.body!.invocationId);

describe('13 REQ-006 同步调用', () => {
  it('QUEUED → REVIEWING：持久化后调用、幂等键 = invocationId、结果保存、占用释放、冻结保持到验收', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set((req) => syncOk(req));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.job.status).toBe('REVIEWING');
    expect(s.node).toMatchObject({ status: 'SUCCEEDED', outputText: '文案结果', simulated: true });
    expect(s.inv).toMatchObject({
      status: 'SUCCEEDED',
      attemptCount: 1,
      idempotencyKey: s.inv!.id,
    });
    expect(s.inv!.attempts).toHaveLength(1);
    expect(s.inv!.attempts[0]).toMatchObject({ attemptNo: 1, statusCode: 200 });
    expect(s.lease?.status).toBe('RELEASED');
    expect(s.hold.status).toBe('HELD');
    const [req] = postsOf();
    expect(req!.headers['idempotency-key']).toBe(s.inv!.id);
    expect(req!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req!.body).toMatchObject({
      invocationId: s.inv!.id,
      input: { prompt: '咖啡' },
      attachments: [],
    });
    expect(await eventsOf(ids.runId)).toEqual([
      'job.queued',
      'run.started',
      'node.started',
      'invocation.sent',
      'node.completed',
      'run.succeeded',
    ]);
    // 重复投递：不再调用
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    expect(postsOf()).toHaveLength(1);
  });

  it('429 两次后成功：共 3 次尝试、同一幂等键；可能已执行，重试期间保留占用并由下次尝试接管（第 3 轮 N-02）', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    let n = 0;
    stub.set((req) =>
      ++n <= 2 ? { status: 429, headers: { 'retry-after': '0' }, json: {} } : syncOk(req),
    );
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    let s = await stateOf(db, ids);
    expect(s.run.status).toBe('RETRY_WAIT');
    expect(s.inv!.status).toBe('RETRY_WAIT');
    // 429 不能证明未执行：占用保留到安全过期，而不是释放
    expect(s.lease!.status).toBe('ACTIVE');
    expect(s.lease!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
    const heldToken = s.lease!.fencingToken;
    expect(
      await db.outboxEvent.count({
        where: { dedupKey: `dispatch:${ids.nodeRunId}:i${s.inv!.id}:a2` },
      }),
    ).toBe(1);
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    s = await stateOf(db, ids);
    expect(s.inv!.attempts.map((x) => [x.attemptNo, x.statusCode])).toEqual(
      expect.arrayContaining([
        [1, 429],
        [2, 429],
        [3, 200],
      ]),
    );
    expect(new Set(postsOf().map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(s.run.status).toBe('SUCCEEDED');
    // 同一占用被接管（换新 token），成功后释放；整个过程只有一条占用记录
    expect(s.lease!.status).toBe('RELEASED');
    expect(s.lease!.fencingToken).not.toBe(heldToken);
    expect(await db.serviceLease.count({ where: { invocationId: s.inv!.id } })).toBe(1);
  });

  it('401：1 次尝试即失败，冻结全部释放', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 401, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('failed');
    const s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({
      status: 'FAILED',
      attemptCount: 1,
      errorCode: 'AGENT_AUTH_FAILED',
    });
    expect(s.run).toMatchObject({ status: 'FAILED', errorCode: 'AGENT_AUTH_FAILED' });
    expect(s.job.status).toBe('FAILED');
    expect(s.node.status).toBe('FAILED');
    expect(s.hold.status).toBe('RELEASED');
    expect(await balanceOf(ids.ownerId)).toEqual({ available: 1000, held: 0 });
    expect(s.lease!.status).toBe('RELEASED');
  });

  it('超时且服务不支持幂等：不重试，进入 UNKNOWN_OUTCOME，冻结保持', async () => {
    const a = await publishAgent(db, stub.base, { idempotent: false, timeoutSeconds: 1 });
    const ids = await acceptJob(db, a);
    stub.set((req) => ({ ...syncOk(req), delayMs: 2_500 }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('unknown');
    const s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'UNKNOWN', attemptCount: 1, errorCode: 'AGENT_TIMEOUT' });
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.hold.status).toBe('HELD');
    expect(postsOf()).toHaveLength(1);
    expect(await eventsOf(ids.runId)).toContain('invocation.uncertain');
  });

  it('只发送用户确认的附件（短期签名地址），未确认的不出现在请求中', async () => {
    const a = await publishAgent(db, stub.base);
    const owner = await db.user.create({
      data: { email: `o-${Date.now()}@x.com`, passwordHash: 'x', nickname: 'o' },
    });
    await (await import('@agent-studio/database')).credits.openAccount(db, owner.id, 1000);
    const mk = (name: string) =>
      db.attachment.create({
        data: {
          ownerId: owner.id,
          storageKey: `k/${name}-${Date.now()}`,
          filename: name,
          contentType: 'text/plain',
          size: 3,
          sha256: 'x',
        },
      });
    const ok = await mk('ok.txt');
    const secret = await mk('secret.txt');
    const ids = await acceptJob(db, a, {
      ownerId: owner.id,
      attachmentIds: [ok.id, secret.id],
      confirmedAttachmentIds: [ok.id],
    });
    stub.set((req) => syncOk(req));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    const sent = postsOf()[0]!.body!.attachments as { name: string; url: string }[];
    expect(sent.map((x) => x.name)).toEqual(['ok.txt']);
    const u = new URL(sent[0]!.url);
    expect(u.pathname).toBe(`/api/v1/attachments/${ok.id}/content`);
    expect(Number(u.searchParams.get('exp')) * 1000 - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    expect(JSON.stringify(postsOf()[0]!.body)).not.toContain(secret.id);
  });
});

describe('13 REQ-006.01 并发租约与 fencing', () => {
  it('满载时延迟重新排队；超过等待期限 → AGENT_SATURATED 失败并释放冻结', async () => {
    const a = await publishAgent(db, stub.base, {
      maxConcurrency: 1,
      mode: 'async',
      timeoutSeconds: 600,
    });
    const busy = await acceptJob(db, a);
    const ids = await acceptJob(db, a);
    stub.set((req) => asyncAccepted(req));
    expect(await dispatchNode(deps, busy.nodeRunId)).toBe('accepted');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('saturated');
    const retry = await db.outboxEvent.findFirst({
      where: { dedupKey: { startsWith: `dispatch:${ids.nodeRunId}:sat:` } },
    });
    expect(retry?.delayMs).toBe(3000);
    expect((await stateOf(db, ids)).run.status).toBe('QUEUED');
    await db.nodeRun.update({
      where: { id: ids.nodeRunId },
      data: { readyAt: new Date(Date.now() - 6 * 60_000) },
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('failed');
    const s = await stateOf(db, ids);
    expect(s.run).toMatchObject({ status: 'FAILED', errorCode: 'AGENT_SATURATED' });
    expect(s.hold.status).toBe('RELEASED');
    expect(postsOf()).toHaveLength(1);
  });

  it('租约过期后旧持有者写入被拒绝；恢复器按同一幂等键重放，结果不重复', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    let n = 0;
    stub.set(async (req) => {
      n += 1;
      if (n === 1) {
        // 调用进行中：租约被判定过期（模拟 Worker 暂停）
        await db.serviceLease.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
      }
      return syncOk(req);
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('stale');
    let s = await stateOf(db, ids);
    expect(s.inv!.status).toBe('SENT');
    expect(s.run.status).toBe('RUNNING');
    const report = await recoverOnce(deps);
    expect(report.replayed).toBe(1);
    s = await stateOf(db, ids);
    expect(s.inv!.status).toBe('RETRY_WAIT');
    // 中断前的请求可能仍在远端执行：占用不释放，重放时接管（第 3 轮 N-02）
    expect(s.lease!.status).toBe('EXPIRED_PENDING_RECONCILE');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    expect((await stateOf(db, ids)).lease!.status).toBe('RELEASED');
    s = await stateOf(db, ids);
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.inv!.attemptCount).toBe(2);
    expect(new Set(postsOf().map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(await db.runEvent.count({ where: { runId: ids.runId, type: 'node.completed' } })).toBe(
      1,
    );
  });

  it('调用发出后 Worker 中断且服务不支持幂等：恢复器判定结果不明，不重放', async () => {
    const a = await publishAgent(db, stub.base, { idempotent: false });
    const ids = await acceptJob(db, a);
    stub.set(async (req) => {
      await db.serviceLease.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
      return syncOk(req);
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('stale');
    const report = await recoverOnce(deps);
    expect(report.uncertain).toBe(1);
    const s = await stateOf(db, ids);
    expect(s.inv!.status).toBe('UNKNOWN');
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    // 远端可能仍在执行：执行期限 + 宽限之前继续占用（CR 第 2 轮 I-03）
    expect(s.lease!.status).toBe('EXPIRED_PENDING_RECONCILE');
    await recoverOnce(deps);
    expect((await stateOf(db, ids)).lease!.status).toBe('EXPIRED_PENDING_RECONCILE');
    // 安全过期后由恢复器释放
    await db.agentInvocation.update({
      where: { id: s.inv!.id },
      data: {
        deadline: new Date(Date.now() - 61_000),
        remoteEndAt: new Date(Date.now() - 61_000),
      },
    });
    await recoverOnce(deps);
    expect((await stateOf(db, ids)).lease!.status).toBe('RELEASED');
    expect(s.hold.status).toBe('HELD');
    expect(postsOf()).toHaveLength(1);
  });
});

describe('13 REQ-007 异步轮询', () => {
  it('受理后 Worker 不阻塞、占用保持；RUNNING 3 次后 SUCCEEDED，查询次数 = 4', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    let polls = 0;
    stub.set((req) => {
      if (req.method === 'POST') return asyncAccepted(req);
      polls += 1;
      return polls <= 3
        ? taskStatus(firstInv(), 'RUNNING')
        : taskStatus(firstInv(), 'SUCCEEDED', { output: { text: '异步结果', artifacts: [] } });
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
    let s = await stateOf(db, ids);
    const inv = s.inv!.id;
    expect(s.run.status).toBe('WAITING_EXTERNAL');
    expect(s.node.status).toBe('WAITING_EXTERNAL');
    expect(s.inv).toMatchObject({ status: 'ACCEPTED', externalTaskId: 'task_1' });
    expect(s.lease!.status).toBe('ACTIVE');
    expect(s.lease!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
    const first = await db.outboxEvent.findUniqueOrThrow({
      where: { dedupKey: `status:${inv}:1` },
    });
    expect(first.delayMs).toBe(1000);
    for (let i = 1; i <= 3; i += 1) {
      expect(await pollInvocation(deps, inv, i)).toBe('running');
      expect(await db.outboxEvent.count({ where: { dedupKey: `status:${inv}:${i + 1}` } })).toBe(1);
    }
    // 重复投递同一序号：认领不到
    expect(await pollInvocation(deps, inv, 3)).toBe('skipped');
    expect(await pollInvocation(deps, inv, 4)).toBe('succeeded');
    s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'SUCCEEDED', pollCount: 4 });
    expect(s.node.outputText).toBe('异步结果');
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.job.status).toBe('REVIEWING');
    expect(s.lease!.status).toBe('RELEASED');
    expect(polls).toBe(4);
    expect(postsOf()).toHaveLength(1);
  });

  it('超过执行期限仍未完成 → UNKNOWN_OUTCOME；轮询期间“重启”（直接按序号继续）不丢进度', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    stub.set((req) =>
      req.method === 'POST' ? asyncAccepted(req) : taskStatus(firstInv(), 'RUNNING'),
    );
    await dispatchNode(deps, ids.nodeRunId);
    const inv = (await stateOf(db, ids)).inv!;
    expect(await pollInvocation(deps, inv.id, 1)).toBe('running');
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: { deadline: new Date(Date.now() - 1) },
    });
    expect(await pollInvocation(deps, inv.id, 2)).toBe('unknown');
    const s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'UNKNOWN', pollCount: 2 });
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(s.hold.status).toBe('HELD');
    // 结果不明：占用保留到执行期限 + 宽限，期满后由恢复器释放（CR 第 2 轮 I-03）
    expect(s.lease!.status).toBe('ACTIVE');
    expect(s.lease!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
    await db.agentInvocation.update({
      where: { id: inv.id },
      data: {
        deadline: new Date(Date.now() - 61_000),
        remoteEndAt: new Date(Date.now() - 61_000),
      },
    });
    await db.serviceLease.update({
      where: { invocationId: inv.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await recoverOnce(deps);
    expect((await stateOf(db, ids)).lease!.status).toBe('RELEASED');
  });
});

describe('13 REQ-009 取消', () => {
  it('异步任务轮询期间取消：不再发起新调用，继续查询到外部终态后 Run CANCELLED，冻结全部释放', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 600 });
    const ids = await acceptJob(db, a);
    let done = false;
    stub.set((req) =>
      req.method === 'POST'
        ? asyncAccepted(req)
        : done
          ? taskStatus(firstInv(), 'SUCCEEDED', { output: { text: '晚到', artifacts: [] } })
          : taskStatus(firstInv(), 'RUNNING'),
    );
    await dispatchNode(deps, ids.nodeRunId);
    const inv = (await stateOf(db, ids)).inv!;
    await db.$transaction(async (tx) => {
      const r = (await runs.lockRun(tx, ids.runId))!;
      await runs.transition(tx, 'run', r.id, 'CANCEL_REQUESTED', { cancelRequestedAt: new Date() });
    });
    expect(await pollInvocation(deps, inv.id, 1)).toBe('running');
    // 取消请求期间的重复派发不会发起新调用
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    done = true;
    expect(await pollInvocation(deps, inv.id, 2)).toBe('cancelled');
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('CANCELLED');
    expect(s.job.status).toBe('CANCELLED');
    expect(s.hold.status).toBe('RELEASED');
    expect(await balanceOf(ids.ownerId)).toEqual({ available: 1000, held: 0 });
    expect(s.inv!.attempts).toHaveLength(1);
    expect(postsOf()).toHaveLength(1);
  });

  it('等待重试期间请求取消（此前尝试确定未执行）：以取消收尾并释放冻结，不再调用', async () => {
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set(() => ({ status: 429, headers: { 'retry-after': '0' }, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    // 模拟连接失败等"确定未执行"的可重试错误（429/503 由网关一律标记可能已执行）
    await db.agentInvocation.updateMany({
      where: { nodeRunId: ids.nodeRunId },
      data: { mayHaveExecuted: false },
    });
    await db.$transaction(async (tx) => {
      await runs.cancelRun(tx, (await runs.lockRun(tx, ids.runId))!);
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('CANCELLED');
    expect(s.inv!.status).toBe('CANCELLED');
    expect(s.hold.status).toBe('RELEASED');
    expect(postsOf()).toHaveLength(1);
  });
});

describe('13 REQ-010 恢复', () => {
  it('补投丢失的派发；已请求取消且无在途调用的 Run 以取消收尾；过期报价标记', async () => {
    const a = await publishAgent(db, stub.base);
    const lost = await acceptJob(db, a);
    await db.outboxEvent.updateMany({
      data: { status: 'SENT', createdAt: new Date(Date.now() - 120_000) },
    });
    await db.$executeRaw`UPDATE node_runs SET updated_at = now() - interval '2 minutes' WHERE id = ${lost.nodeRunId}::uuid`;
    const c = await acceptJob(db, a);
    await db.run.update({ where: { id: c.runId }, data: { status: 'RUNNING' } });
    await db.run.update({ where: { id: c.runId }, data: { status: 'CANCEL_REQUESTED' } });
    await db.quote.updateMany({ data: { status: 'ACTIVE', expiresAt: new Date(Date.now() - 1) } });
    const r = await recoverOnce(deps);
    expect(r.redispatched).toBe(1);
    expect(r.cancelled).toBe(1);
    expect(r.expiredQuotes).toBe(2);
    expect(
      await db.outboxEvent.count({
        where: { dedupKey: { startsWith: `dispatch:${lost.nodeRunId}:rec:` } },
      }),
    ).toBe(1);
    expect((await stateOf(db, c)).run.status).toBe('CANCELLED');
    // 再次核对不会重复补投
    expect((await recoverOnce(deps)).redispatched).toBe(0);
  });
});
