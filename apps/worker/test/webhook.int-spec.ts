import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { STREAM_DELTA_LIMITS } from '@agent-studio/contracts';
import { createPrismaClient, resetDatabase, runs } from '@agent-studio/database';
import { cancelRemote } from '../src/execution/cancel';
import type { ExecDeps } from '../src/execution/deps';
import { dispatchNode } from '../src/execution/dispatch';
import { recoverOnce } from '../src/execution/recovery';
import { pollInvocation } from '../src/execution/status';
import { flushDeltas, processWebhookEvent, splitUtf8 } from '../src/execution/webhook';
import {
  acceptJob,
  asyncAccepted,
  makeDeps,
  publishAgent,
  startStub,
  stateOf,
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

const gets = () => stub.requests.filter((r) => r.method === 'GET');
const eventsOf = async (runId: string) =>
  (await db.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map((e) => e.type);

/** 异步受理后的调用：状态 ACCEPTED、外部任务 task_1、第 1 次查询已排期。 */
async function accepted(o: { cancel?: boolean; streaming?: boolean } = {}) {
  const a = await publishAgent(db, stub.base, { mode: 'async', ...o });
  const ids = await acceptJob(db, a);
  stub.set((req) => asyncAccepted(req));
  expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
  const inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodeRunId } });
  stub.requests.length = 0;
  return { ...ids, agentId: a.agentId, invocationId: inv.id };
}

/** 与 API 接收端写入相同的 Inbox 行（验签与归属已在 API 完成）。 */
async function inbox(
  f: { agentId: string; invocationId: string },
  type: string,
  seq: number,
  extra: Record<string, unknown> = {},
) {
  const text = (extra.delta as { text?: string } | undefined)?.text;
  const row = await db.webhookEvent.create({
    data: {
      agentId: f.agentId,
      eventId: `evt_${randomUUID()}`,
      invocationId: f.invocationId,
      type,
      seq,
      payloadDigest: 'x',
      payload: { type, sequence: seq, ...extra },
      deltaBytes: text ? Buffer.byteLength(text) : 0,
    },
  });
  return row.id;
}

const succeeded = (invocationId: string) =>
  taskStatus(invocationId, 'SUCCEEDED', { output: { text: '异步结果', artifacts: [] } });

describe('20 REQ-003 终态回调以立即查询确认（D-01）', () => {
  it('成功回调：立即查询一次并收尾，已排好的延迟查询认领不到序号；重复成功回调不再查询、不重复计费', async () => {
    const f = await accepted();
    stub.set(() => succeeded(f.invocationId));
    const ev = await inbox(f, 'invocation.succeeded', 3);
    const r = await processWebhookEvent(deps, ev);
    expect(r).toMatchObject({ result: 'processed', runId: f.runId });
    expect(gets()).toHaveLength(1);
    const s = await stateOf(db, f);
    expect(s.inv).toMatchObject({ status: 'SUCCEEDED', pollCount: 1 });
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.job.status).toBe('REVIEWING');
    expect(s.hold).toMatchObject({ status: 'HELD' });
    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: ev } })).status).toBe(
      'PROCESSED',
    );
    // 原先排好的第 1 次查询：序号已被回调触发的查询认领
    expect(await pollInvocation(deps, f.invocationId, 1)).toBe('skipped');
    // 同一事件重复处理、另一条重复的成功回调
    expect(await processWebhookEvent(deps, ev)).toEqual({ result: 'skipped' });
    const dup = await inbox(f, 'invocation.succeeded', 4);
    expect(await processWebhookEvent(deps, dup)).toMatchObject({ result: 'ignored' });
    expect(gets()).toHaveLength(1);
    const after = await stateOf(db, f);
    expect(after.hold.status).toBe('HELD');
    expect(after.run.status).toBe('SUCCEEDED');
    expect((await eventsOf(f.runId)).filter((t) => t === 'node.completed')).toHaveLength(1);
  });

  it('失败回调与查询一致：按未交付收尾并释放冻结', async () => {
    const f = await accepted();
    stub.set(() =>
      taskStatus(f.invocationId, 'FAILED', {
        error: { code: 'MODEL_ERROR', message: '失败', retryable: false },
      }),
    );
    const ev = await inbox(f, 'invocation.failed', 3);
    expect(await processWebhookEvent(deps, ev)).toMatchObject({ result: 'processed' });
    const s = await stateOf(db, f);
    expect(s.inv?.status).toBe('FAILED');
    expect(s.run.status).toBe('FAILED');
    expect(s.hold.status).toBe('RELEASED');
  });

  it('回调成功但查询仍在执行：不收尾，事件记为冲突，按退避排下一次查询', async () => {
    const f = await accepted();
    stub.set(() => taskStatus(f.invocationId, 'RUNNING'));
    const ev = await inbox(f, 'invocation.succeeded', 3);
    expect(await processWebhookEvent(deps, ev)).toMatchObject({
      result: 'conflict',
      poll: 'running',
    });
    const s = await stateOf(db, f);
    expect(s.inv).toMatchObject({ status: 'ACCEPTED', pollCount: 1 });
    expect(s.run.status).toBe('WAITING_EXTERNAL');
    expect(await db.outboxEvent.count({ where: { dedupKey: `status:${f.invocationId}:2` } })).toBe(
      1,
    );
    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: ev } })).status).toBe(
      'CONFLICT',
    );
  });

  it('回调成功但查询为失败（冲突）：不依据任何一方结算，转结果不明人工核对，冻结保持', async () => {
    const f = await accepted();
    stub.set(() =>
      taskStatus(f.invocationId, 'FAILED', {
        error: { code: 'MODEL_ERROR', message: '失败', retryable: false },
      }),
    );
    const ev = await inbox(f, 'invocation.succeeded', 3);
    expect(await processWebhookEvent(deps, ev)).toMatchObject({
      result: 'conflict',
      poll: 'conflict',
    });
    const s = await stateOf(db, f);
    expect(s.inv).toMatchObject({ status: 'UNKNOWN', errorCode: 'WEBHOOK_CONFLICT' });
    expect(s.run).toMatchObject({ status: 'UNKNOWN_OUTCOME', errorCode: 'WEBHOOK_CONFLICT' });
    expect(s.hold.status).toBe('HELD');
  });

  it('乱序：先处理成功、后到执行中，状态不回退；终态后的回调只作观测', async () => {
    const f = await accepted();
    stub.set(() => succeeded(f.invocationId));
    const done = await inbox(f, 'invocation.succeeded', 9);
    const late = await inbox(f, 'invocation.running', 1, { status: 'RUNNING' });
    expect(await processWebhookEvent(deps, done)).toMatchObject({ result: 'processed' });
    expect(await processWebhookEvent(deps, late)).toMatchObject({ result: 'processed' });
    const failedLate = await inbox(f, 'invocation.failed', 10);
    expect(await processWebhookEvent(deps, failedLate)).toMatchObject({ result: 'ignored' });
    const s = await stateOf(db, f);
    expect(s.inv?.status).toBe('SUCCEEDED');
    expect(s.run.status).toBe('SUCCEEDED');
    expect(gets()).toHaveLength(1);
  });

  const statusOf = (invocationId: string, o: 'SUCCEEDED' | 'FAILED' | 'CANCELLED') =>
    o === 'SUCCEEDED'
      ? succeeded(invocationId)
      : o === 'FAILED'
        ? taskStatus(invocationId, 'FAILED', {
            error: { code: 'MODEL_ERROR', message: '失败', retryable: false },
          })
        : taskStatus(invocationId, 'CANCELLED');
  const claimType = {
    SUCCEEDED: 'invocation.succeeded',
    FAILED: 'invocation.failed',
    CANCELLED: 'invocation.cancelled',
  } as const;
  const OUTCOMES = ['SUCCEEDED', 'FAILED', 'CANCELLED'] as const;

  // CR S-02：三种终态严格比较，FAILED 与 CANCELLED 不互相替代
  for (const claimed of OUTCOMES)
    for (const observed of OUTCOMES)
      it(`终态矩阵：回调 ${claimed} × 查询 ${observed}`, async () => {
        const f = await accepted();
        stub.set(() => statusOf(f.invocationId, observed));
        const ev = await inbox(f, claimType[claimed], 9);
        const r = await processWebhookEvent(deps, ev);
        const s = await stateOf(db, f);
        if (claimed === observed) {
          expect(r).toMatchObject({ result: 'processed' });
          expect(s.inv?.status).toBe(observed === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED');
        } else {
          expect(r).toMatchObject({ result: 'conflict', poll: 'conflict' });
          expect(s.inv).toMatchObject({ status: 'UNKNOWN', errorCode: 'WEBHOOK_CONFLICT' });
          expect(s.run.status).toBe('UNKNOWN_OUTCOME');
          expect(s.hold.status).toBe('HELD');
          expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: ev } })).status).toBe(
            'CONFLICT',
          );
        }
      });

  it('声明持久化：确认查询仍在执行，之后的普通退避查询得到不同终态时同样转人工核对（CR S-01）', async () => {
    const f = await accepted();
    stub.set(() => taskStatus(f.invocationId, 'RUNNING'));
    const ev = await inbox(f, 'invocation.succeeded', 9);
    expect(await processWebhookEvent(deps, ev)).toMatchObject({
      result: 'conflict',
      poll: 'running',
    });
    expect(
      await db.agentInvocation.findUniqueOrThrow({ where: { id: f.invocationId } }),
    ).toMatchObject({ claimedOutcome: 'SUCCEEDED', claimEventId: ev });
    stub.set(() => statusOf(f.invocationId, 'FAILED'));
    // 退避任务载荷只有序号，不带声明
    expect(await pollInvocation(deps, f.invocationId, 2)).toBe('conflict');
    const s = await stateOf(db, f);
    expect(s.inv).toMatchObject({ status: 'UNKNOWN', errorCode: 'WEBHOOK_CONFLICT' });
    expect(s.hold.status).toBe('HELD');
  });

  it('冲突时调用已被更新的查询取代：不记虚假的人工核对结果（CR S-01）', async () => {
    const f = await accepted();
    stub.set(async () => {
      // 查询在途时另一次查询认领了下一序号
      await db.agentInvocation.update({
        where: { id: f.invocationId },
        data: { pollCount: { increment: 1 } },
      });
      return statusOf(f.invocationId, 'FAILED');
    });
    const ev = await inbox(f, 'invocation.succeeded', 9);
    const r = await processWebhookEvent(deps, ev);
    expect(r).toMatchObject({ poll: 'late' });
    expect((await stateOf(db, f)).inv?.status).toBe('ACCEPTED');
    const row = await db.webhookEvent.findUniqueOrThrow({ where: { id: ev } });
    expect(row.status).toBe('PROCESSED');
    expect(row.note).not.toContain('人工核对');
  });

  it('同一事件并发处理只查询一次；重复的相同声明只记观测；先后不同的声明转人工核对（CR M-03）', async () => {
    const f = await accepted();
    stub.set(() => taskStatus(f.invocationId, 'RUNNING'));
    const ev = await inbox(f, 'invocation.failed', 9);
    const both = await Promise.all([processWebhookEvent(deps, ev), processWebhookEvent(deps, ev)]);
    expect(both.filter((r) => r.result === 'skipped')).toHaveLength(1);
    expect(gets()).toHaveLength(1);
    const same = await inbox(f, 'invocation.failed', 19);
    expect(await processWebhookEvent(deps, same)).toMatchObject({ result: 'ignored' });
    expect(gets()).toHaveLength(1);
    const other = await inbox(f, 'invocation.succeeded', 29);
    expect(await processWebhookEvent(deps, other)).toMatchObject({ result: 'conflict' });
    const s = await stateOf(db, f);
    expect(s.inv).toMatchObject({ status: 'UNKNOWN', errorCode: 'WEBHOOK_CONFLICT' });
    expect(s.hold.status).toBe('HELD');
    expect(gets()).toHaveLength(1);
  });

  it('恢复：长时间未处理的回调事件重新投递一次', async () => {
    const f = await accepted();
    const ev = await inbox(f, 'invocation.succeeded', 3);
    await db.webhookEvent.update({
      where: { id: ev },
      data: { receivedAt: new Date(Date.now() - 5 * 60_000) },
    });
    expect((await recoverOnce(deps)).webhooks).toBe(1);
    expect((await recoverOnce(deps)).webhooks).toBe(0);
  });
});

describe('20 REQ-004 流式片段合并', () => {
  const delta = (text: string) => ({ status: 'RUNNING', delta: { text } });
  const deltaEvents = async (runId: string) =>
    db.runEvent.findMany({
      where: { runId, type: { in: ['message.delta', 'message.delta_truncated'] } },
      orderBy: { seq: 'asc' },
    });

  it('高频片段按序号合并为少量事件；迟到或重复序号丢弃', async () => {
    const f = await accepted({ streaming: true });
    // 50 个片段，乱序写入
    const order = Array.from({ length: 50 }, (_, i) => i + 2).reverse();
    for (const seq of order) await inbox(f, 'invocation.delta', seq, delta(`[${seq}]`));
    const r = await flushDeltas(deps, f.invocationId);
    expect(r).toMatchObject({ result: 'flushed', events: 1 });
    const evs = await deltaEvents(f.runId);
    expect(evs).toHaveLength(1);
    const text = (evs[0]!.payload as { text: string }).text;
    expect(text.startsWith('[2][3][4]')).toBe(true);
    expect(text.endsWith('[51]')).toBe(true);
    expect(
      (await db.agentInvocation.findUniqueOrThrow({ where: { id: f.invocationId } })).deltaSeq,
    ).toBe(51);
    // 迟到片段
    const stale = await inbox(f, 'invocation.delta', 10, delta('late'));
    expect(await flushDeltas(deps, f.invocationId)).toMatchObject({ result: 'ignored' });
    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: stale } })).status).toBe(
      'IGNORED',
    );
    expect(await deltaEvents(f.runId)).toHaveLength(1);
    expect((await db.run.findUniqueOrThrow({ where: { id: f.runId } })).deltaBytes).toBe(
      Buffer.byteLength(text),
    );
  });

  it('单事件不超过 4 KB（不切断字符）；单 Run 超过 256 KB 后写一次提示，之后的片段丢弃', async () => {
    const f = await accepted({ streaming: true });
    await inbox(f, 'invocation.delta', 2, delta('汉'.repeat(4000)));
    expect(await flushDeltas(deps, f.invocationId)).toMatchObject({ result: 'flushed', events: 3 });
    const evs = await deltaEvents(f.runId);
    for (const e of evs)
      expect(Buffer.byteLength((e.payload as { text: string }).text)).toBeLessThanOrEqual(
        STREAM_DELTA_LIMITS.maxEventBytes,
      );
    expect(evs.map((e) => (e.payload as { text: string }).text).join('')).toBe('汉'.repeat(4000));

    await db.run.update({
      where: { id: f.runId },
      data: { deltaBytes: STREAM_DELTA_LIMITS.maxRunBytes - 10 },
    });
    await inbox(f, 'invocation.delta', 3, delta('x'.repeat(100)));
    expect(await flushDeltas(deps, f.invocationId)).toMatchObject({ result: 'flushed', events: 2 });
    const after = await deltaEvents(f.runId);
    expect(after.at(-1)!.type).toBe('message.delta_truncated');
    expect((after.at(-2)!.payload as { text: string }).text).toBe('x'.repeat(10));
    await inbox(f, 'invocation.delta', 4, delta('more'));
    expect(await flushDeltas(deps, f.invocationId)).toMatchObject({ result: 'ignored' });
    expect(await deltaEvents(f.runId)).toHaveLength(after.length);
    expect((await db.run.findUniqueOrThrow({ where: { id: f.runId } })).deltaBytes).toBe(
      STREAM_DELTA_LIMITS.maxRunBytes,
    );
  });

  it('预算恰好用完或只剩不足一个字符：提示只写一次，之后的片段全部丢弃（CR M-01）', async () => {
    const f = await accepted({ streaming: true });
    await db.run.update({
      where: { id: f.runId },
      data: { deltaBytes: STREAM_DELTA_LIMITS.maxRunBytes },
    });
    await inbox(f, 'invocation.delta', 2, delta('abc'));
    expect(await flushDeltas(deps, f.invocationId)).toMatchObject({ result: 'flushed', events: 1 });
    expect((await deltaEvents(f.runId)).map((e) => e.type)).toEqual(['message.delta_truncated']);

    const g = await accepted({ streaming: true });
    await db.run.update({
      where: { id: g.runId },
      data: { deltaBytes: STREAM_DELTA_LIMITS.maxRunBytes - 1 },
    });
    for (const [seq, text] of [
      [2, '汉'],
      [3, '汉'],
      [4, 'a'],
    ] as const) {
      await inbox(g, 'invocation.delta', seq, delta(text));
      await flushDeltas(deps, g.invocationId);
    }
    expect((await deltaEvents(g.runId)).map((e) => e.type)).toEqual(['message.delta_truncated']);
    expect(await db.run.findUniqueOrThrow({ where: { id: g.runId } })).toMatchObject({
      deltaBytes: STREAM_DELTA_LIMITS.maxRunBytes - 1,
      deltaTruncated: true,
    });
  });

  it('调用已结束后到达的片段只作观测', async () => {
    const f = await accepted({ streaming: true });
    stub.set(() => succeeded(f.invocationId));
    await pollInvocation(deps, f.invocationId, 1);
    const id = await inbox(f, 'invocation.delta', 2, delta('晚到'));
    expect(await flushDeltas(deps, f.invocationId)).toMatchObject({ result: 'ignored' });
    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id } })).status).toBe('IGNORED');
    expect(await deltaEvents(f.runId)).toHaveLength(0);
  });

  it('splitUtf8 按字节切分且保持原文', () => {
    const s = 'ab汉字😀cd'.repeat(50);
    const parts = splitUtf8(s, 7);
    expect(parts.join('')).toBe(s);
    for (const p of parts) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(7);
  });
});

describe('20 REQ-005 远程取消', () => {
  const requestCancel = (runId: string) =>
    db.$transaction(async (tx) => {
      await runs.transition(tx, 'run', runId, 'CANCEL_REQUESTED', {
        cancelRequestedAt: new Date(),
      });
      return runs.requestRemoteCancel(tx, runId);
    });

  it('服务方接收取消并确认 CANCELLED 后 Run 取消、冻结释放；请求使用同一凭据与注册的取消地址', async () => {
    const f = await accepted({ cancel: true });
    expect(await requestCancel(f.runId)).toBe(1);
    let cancelled = false;
    stub.set((req) => {
      if (req.method === 'POST' && req.path.endsWith('/cancel')) {
        cancelled = true;
        return taskStatus(f.invocationId, 'CANCELLED');
      }
      return cancelled
        ? taskStatus(f.invocationId, 'CANCELLED')
        : taskStatus(f.invocationId, 'RUNNING');
    });
    const r = await cancelRemote(deps, f.invocationId, 1);
    expect(r).toMatchObject({ result: 'requested', poll: 'failed' });
    const post = stub.requests.find((x) => x.method === 'POST')!;
    expect(post.path).toBe('/agents/x/tasks/task_1/cancel');
    expect(post.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(post.body).toMatchObject({ invocationId: f.invocationId, externalTaskId: 'task_1' });
    const s = await stateOf(db, f);
    expect(s.inv?.status).toBe('FAILED');
    expect(s.run.status).toBe('CANCELLED');
    expect(s.hold.status).toBe('RELEASED');
    expect(await eventsOf(f.runId)).toContain('invocation.cancel_sent');
  });

  it('取消已接收但服务方仍在执行：Run 保持取消中，继续轮询', async () => {
    const f = await accepted({ cancel: true });
    await requestCancel(f.runId);
    stub.set((req) =>
      req.method === 'POST' ? { status: 202, json: {} } : taskStatus(f.invocationId, 'RUNNING'),
    );
    expect(await cancelRemote(deps, f.invocationId, 1)).toMatchObject({
      result: 'requested',
      poll: 'running',
    });
    const s = await stateOf(db, f);
    expect(s.run.status).toBe('CANCEL_REQUESTED');
    expect(s.inv?.status).toBe('ACCEPTED');
  });

  it('暂时失败最多重试 3 次（5 秒、15 秒），最终失败只记录事件', async () => {
    const f = await accepted({ cancel: true });
    await requestCancel(f.runId);
    stub.set(() => ({ status: 503, json: {} }));
    expect(await cancelRemote(deps, f.invocationId, 1)).toMatchObject({ result: 'retry' });
    expect(await cancelRemote(deps, f.invocationId, 2)).toMatchObject({ result: 'retry' });
    expect(await cancelRemote(deps, f.invocationId, 3)).toMatchObject({ result: 'failed' });
    const retries = await db.outboxEvent.findMany({
      where: { topic: 'agent-cancel', dedupKey: { not: `cancel:${f.invocationId}:1` } },
      orderBy: { createdAt: 'asc' },
    });
    expect(retries.map((o) => [o.dedupKey, o.delayMs])).toEqual([
      [`cancel:${f.invocationId}:2`, 5000],
      [`cancel:${f.invocationId}:3`, 15000],
    ]);
    const ev = await db.runEvent.findFirstOrThrow({
      where: { runId: f.runId, type: 'invocation.cancel_sent' },
    });
    expect(ev.payload).toMatchObject({ errorCode: 'AGENT_UNAVAILABLE', attemptNo: 3 });
    expect((await stateOf(db, f)).run.status).toBe('CANCEL_REQUESTED');
  });

  it('取消任务投递失败后由恢复补投，沿用原尝试序号；已发送或已耗尽后不再补投（CR M-04）', async () => {
    const f = await accepted({ cancel: true });
    await requestCancel(f.runId);
    const old = new Date(Date.now() - 10 * 60_000);
    await db.outboxEvent.update({
      where: { dedupKey: `cancel:${f.invocationId}:1` },
      data: { status: 'FAILED', createdAt: old },
    });
    const before = await db.outboxEvent.count({ where: { topic: 'agent-cancel' } });
    await recoverOnce(deps);
    const rec = await db.outboxEvent.findMany({
      where: { topic: 'agent-cancel', dedupKey: { startsWith: `cancel:${f.invocationId}:1:rec:` } },
    });
    expect(rec).toHaveLength(1);
    expect(rec[0]!.payload).toMatchObject({ invocationId: f.invocationId, attemptNo: 1 });
    // 补投的任务仍待投递：不重复补投
    await recoverOnce(deps);
    expect(await db.outboxEvent.count({ where: { topic: 'agent-cancel' } })).toBe(before + 1);

    // 第 3 次（最后一次）投递失败：按第 3 次补投，不从头计数
    const g = await accepted({ cancel: true });
    await requestCancel(g.runId);
    await db.outboxEvent.update({
      where: { dedupKey: `cancel:${g.invocationId}:1` },
      data: { status: 'SENT', createdAt: new Date(old.getTime() - 60_000) },
    });
    await db.agentInvocation.update({
      where: { id: g.invocationId },
      data: { cancelAttempt: 2, cancelAttemptedAt: old },
    });
    await runs.enqueueOutbox(
      db,
      'agent-cancel',
      { kind: 'cancel', invocationId: g.invocationId, attemptNo: 3 },
      `cancel:${g.invocationId}:3`,
    );
    await db.outboxEvent.update({
      where: { dedupKey: `cancel:${g.invocationId}:3` },
      data: { status: 'FAILED', createdAt: old },
    });
    await recoverOnce(deps);
    const rec3 = await db.outboxEvent.findFirstOrThrow({
      where: { dedupKey: { startsWith: `cancel:${g.invocationId}:3:rec:` } },
    });
    expect(rec3.payload).toMatchObject({ attemptNo: 3 });

    // 已写 cancel_sent（发送成功或重试耗尽）：不再补投
    const h = await accepted({ cancel: true });
    await requestCancel(h.runId);
    stub.set(() => ({ status: 503, json: {} }));
    await cancelRemote(deps, h.invocationId, 1);
    await cancelRemote(deps, h.invocationId, 2);
    expect(await cancelRemote(deps, h.invocationId, 3)).toMatchObject({ result: 'failed' });
    await db.outboxEvent.update({
      where: { dedupKey: `cancel:${h.invocationId}:1` },
      data: { status: 'FAILED', createdAt: old },
    });
    await recoverOnce(deps);
    expect(
      await db.outboxEvent.count({
        where: { dedupKey: { startsWith: `cancel:${h.invocationId}:1:rec:` } },
      }),
    ).toBe(0);
  });

  const posts = () => stub.requests.filter((r) => r.method === 'POST').length;

  it('同序号的原任务与补投任务：串行或并发都只发送一次；耗尽或已发送成功后迟到的任务跳过（CR 第 2 轮）', async () => {
    // 并发消费同一序号
    const f = await accepted({ cancel: true });
    await requestCancel(f.runId);
    stub.set(() => ({ status: 503, json: {} }));
    const both = await Promise.all([
      cancelRemote(deps, f.invocationId, 1),
      cancelRemote(deps, f.invocationId, 1),
    ]);
    expect(both.filter((r) => r.result === 'skipped')).toHaveLength(1);
    expect(posts()).toBe(1);
    // 串行：第 2、3 次后，迟到的第 3 次任务（恢复补投的重复任务）跳过
    await cancelRemote(deps, f.invocationId, 2);
    expect(await cancelRemote(deps, f.invocationId, 3)).toMatchObject({ result: 'failed' });
    expect(await cancelRemote(deps, f.invocationId, 3)).toEqual({ result: 'skipped' });
    expect(posts()).toBe(3);
    expect(
      await db.runEvent.count({ where: { runId: f.runId, type: 'invocation.cancel_sent' } }),
    ).toBe(1);

    // 已发送成功、外部仍在执行：迟到的同序号任务不再发送
    stub.requests.length = 0;
    const g = await accepted({ cancel: true });
    await requestCancel(g.runId);
    stub.set((req) =>
      req.method === 'POST' ? { status: 202, json: {} } : taskStatus(g.invocationId, 'RUNNING'),
    );
    expect(await cancelRemote(deps, g.invocationId, 1)).toMatchObject({ result: 'requested' });
    expect(await cancelRemote(deps, g.invocationId, 1)).toEqual({ result: 'skipped' });
    expect(posts()).toBe(1);
  });

  it('已认领但发送中断（没有结果）：认领超过 2 分钟后按下一序号补投，计入 3 次上限（CR 第 2 轮）', async () => {
    const f = await accepted({ cancel: true });
    await requestCancel(f.runId);
    const old = new Date(Date.now() - 10 * 60_000);
    await db.outboxEvent.update({
      where: { dedupKey: `cancel:${f.invocationId}:1` },
      data: { status: 'SENT', createdAt: old },
    });
    // 刚认领、仍在发送：不补投
    await db.agentInvocation.update({
      where: { id: f.invocationId },
      data: { cancelAttempt: 1, cancelAttemptedAt: new Date() },
    });
    await recoverOnce(deps);
    expect(await db.outboxEvent.count({ where: { topic: 'agent-cancel' } })).toBe(1);
    await db.agentInvocation.update({
      where: { id: f.invocationId },
      data: { cancelAttemptedAt: old },
    });
    await recoverOnce(deps);
    const rec = await db.outboxEvent.findFirstOrThrow({
      where: { dedupKey: { startsWith: `cancel:${f.invocationId}:2:rec:` } },
    });
    expect(rec.payload).toMatchObject({ attemptNo: 2 });
    // 3 次都已认领：不再补投
    await db.outboxEvent.updateMany({
      where: { topic: 'agent-cancel' },
      data: { status: 'SENT', createdAt: old },
    });
    await db.agentInvocation.update({ where: { id: f.invocationId }, data: { cancelAttempt: 3 } });
    const n = await db.outboxEvent.count({ where: { topic: 'agent-cancel' } });
    await recoverOnce(deps);
    expect(await db.outboxEvent.count({ where: { topic: 'agent-cancel' } })).toBe(n);
  });

  it('未请求取消、未注册取消地址时跳过；取消期间刚受理的调用同样投递取消', async () => {
    const plain = await accepted();
    expect(await requestCancel(plain.runId)).toBe(0);
    expect(await cancelRemote(deps, plain.invocationId, 1)).toEqual({ result: 'skipped' });

    const notCancelled = await accepted({ cancel: true });
    expect(await cancelRemote(deps, notCancelled.invocationId, 1)).toEqual({ result: 'skipped' });

    const a = await publishAgent(db, stub.base, { mode: 'async', cancel: true });
    const ids = await acceptJob(db, a);
    stub.set(async (req) => {
      // 请求在途时用户取消
      await db.run.update({
        where: { id: ids.runId },
        data: { status: 'CANCEL_REQUESTED', cancelRequestedAt: new Date() },
      });
      return asyncAccepted(req);
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
    const inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodeRunId } });
    expect(await db.outboxEvent.count({ where: { dedupKey: `cancel:${inv.id}:1` } })).toBe(1);
  });
});
