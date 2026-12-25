import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPrismaClient,
  credentials,
  type Prisma,
  resetDatabase,
} from '@agent-studio/database';
import { pollAgentTest } from '../src/execution/agent-test-poll';
import type { ExecDeps } from '../src/execution/deps';
import { recoverOnce } from '../src/execution/recovery';
import { pollInvocation } from '../src/execution/status';
import { dispatchNode } from '../src/execution/dispatch';
import {
  acceptJob,
  asyncAccepted,
  makeDeps,
  MASTER,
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

const INV = 'test_inv_1';
const PENDING_ITEMS = [
  { id: 'execute', name: '异步受理（202）', status: 'passed' },
  { id: 'async.status', name: '状态查询格式', status: 'passed' },
  { id: 'async.terminal', name: '异步任务在 1800 秒内完成', status: 'pending' },
  { id: 'output.schema', name: '输出符合 outputSchema 与允许的产物类型', status: 'pending' },
  { id: 'idempotency.replay', name: '同键同输入重放', status: 'passed' },
];

/** 端到端等待中的契约测试记录：凭据取自已发布桩服务（授权给 127.0.0.1） */
async function pendingRecord(o: { outputSchema?: unknown; deadlineMs?: number } = {}) {
  const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 1800 });
  const agent = await db.agent.findUniqueOrThrow({ where: { id: a.agentId } });
  const cred = await db.agentCredential.findUniqueOrThrow({
    where: { agentId: a.agentId },
    include: { versions: true },
  });
  const startedAt = new Date();
  const rec = await db.agentTestRecord.create({
    data: {
      agentId: a.agentId,
      draftRevision: 1,
      mode: 'CONTRACT',
      passed: false,
      durationMs: 20_000,
      items: PENDING_ITEMS as Prisma.InputJsonValue,
      credentialId: cred.id,
      credentialVersion: cred.versions[0]!.version,
      createdById: agent.developerId,
      startedAt,
      e2eStatus: 'PENDING',
      e2eDeadline: new Date(startedAt.getTime() + (o.deadlineMs ?? 1800_000)),
      e2eNextPollAt: new Date(),
      e2eState: {
        invocationId: INV,
        externalTaskId: 'task_1',
        pollAfterMs: 1000,
        seen: ['RUNNING'],
        host: '127.0.0.1',
        target: {
          agentId: a.agentId,
          agentVersionId: null,
          version: 1,
          protocolVersion: 'marketplace-http-v1',
          executionMode: 'async',
          executeUrl: `${stub.base}/agents/x/tasks`,
          statusUrlTemplate: `${stub.base}/agents/x/tasks/{externalTaskId}`,
          inputSchema: {},
          outputSchema: o.outputSchema ?? {},
          allowedArtifactTypes: ['text', 'image'],
          timeoutSeconds: 1800,
          idempotencySupported: true,
        },
      } as Prisma.InputJsonValue,
    },
  });
  return { rec, agentId: a.agentId };
}
const reload = (id: string) => db.agentTestRecord.findUniqueOrThrow({ where: { id } });
const itemsOf = (r: { items: unknown }) =>
  Object.fromEntries((r.items as { id: string; status: string }[]).map((i) => [i.id, i.status]));
const detailOf = (r: { items: unknown }, id: string) =>
  (r.items as { id: string; detail?: string }[]).find((i) => i.id === id)?.detail;
const done = (text = '视频已生成') =>
  taskStatus(INV, 'SUCCEEDED', { output: { text, artifacts: [], simulated: false } });

describe('09 长任务支持：接口测试后台端到端查询', () => {
  it('仍在执行：按退避排下一次（Outbox），重复投递同一序号认领不到；到终态后写回通过', async () => {
    const { rec } = await pendingRecord();
    stub.set(() => taskStatus(INV, 'RUNNING'));
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('running');
    const next = await db.outboxEvent.findUniqueOrThrow({
      where: { dedupKey: `agent-test:${rec.id}:2` },
    });
    expect(next).toMatchObject({
      topic: 'agent-test-status',
      payload: { kind: 'agent-test', recordId: rec.id, pollNo: 2 },
      delayMs: 1000,
    });
    expect((await reload(rec.id)).e2ePollCount).toBe(1);
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('skipped');
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(stub.requests[0]!.path).toBe('/agents/x/tasks/task_1');

    stub.set(() => done());
    expect(await pollAgentTest(deps, rec.id, 2)).toBe('passed');
    const r = await reload(rec.id);
    expect(r).toMatchObject({ e2eStatus: 'PASSED', passed: true, simulated: false });
    expect(r.completedAt).not.toBeNull();
    expect(r.e2eNextPollAt).toBeNull();
    expect(itemsOf(r)).toMatchObject({ 'async.terminal': 'passed', 'output.schema': 'passed' });
    expect(detailOf(r, 'async.terminal')).toMatch(/^耗时 \d+\.\d 秒$/);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    // 结束后的投递不再查询
    expect(await pollAgentTest(deps, rec.id, 3)).toBe('skipped');
    expect(stub.requests).toHaveLength(2);
  });

  it('输出不符合 outputSchema：终态项通过、输出项失败，整体未通过', async () => {
    const { rec } = await pendingRecord({
      outputSchema: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 100 } },
      },
    });
    stub.set(() => done('太短'));
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    const r = await reload(rec.id);
    expect(r).toMatchObject({ e2eStatus: 'FAILED', passed: false });
    expect(itemsOf(r)).toMatchObject({ 'async.terminal': 'passed', 'output.schema': 'failed' });
  });

  it('服务方报告任务失败：终态项失败并带服务方错误', async () => {
    const { rec } = await pendingRecord();
    stub.set(() =>
      taskStatus(INV, 'FAILED', {
        error: { code: 'MODEL_ERROR', message: '模型出错', retryable: false },
      }),
    );
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    const r = await reload(rec.id);
    expect(itemsOf(r)).toMatchObject({ 'async.terminal': 'failed', 'output.schema': 'skipped' });
    expect(detailOf(r, 'async.terminal')).toContain('MODEL_ERROR');
  });

  it('查询暂时失败（5xx）：不判失败，按退避继续', async () => {
    const { rec } = await pendingRecord();
    stub.set(() => ({ status: 503, json: {} }));
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('running');
    expect((await reload(rec.id)).e2eStatus).toBe('PENDING');
    expect(await db.outboxEvent.count({ where: { dedupKey: `agent-test:${rec.id}:2` } })).toBe(1);
  });

  it('超过截止时间：不再查询，终态项失败', async () => {
    const { rec } = await pendingRecord({ deadlineMs: -1 });
    stub.set(() => done());
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    const r = await reload(rec.id);
    expect(detailOf(r, 'async.terminal')).toBe('未在 1800 秒内到达终态');
    expect(stub.requests).toHaveLength(0);
  });

  it('CR I-03：下一次排期不晚于截止前 1 秒（短超时 + 大 pollAfterMs 仍有最后一次查询）', async () => {
    const { rec } = await pendingRecord({ deadlineMs: 15_000 });
    await db.agentTestRecord.update({
      where: { id: rec.id },
      data: { e2eState: { ...(rec.e2eState as object), pollAfterMs: 60_000 } },
    });
    stub.set(() => taskStatus(INV, 'RUNNING'));
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('running');
    const next = await db.outboxEvent.findUniqueOrThrow({
      where: { dedupKey: `agent-test:${rec.id}:2` },
    });
    expect(next.delayMs).toBeGreaterThan(12_000);
    expect(next.delayMs).toBeLessThanOrEqual(14_000);
  });

  it('CR S-01：查询发出时未到期、成功响应在截止时间之后才返回：不算通过', async () => {
    const { rec } = await pendingRecord({ deadlineMs: 400 });
    stub.set(() => ({ ...done(), delayMs: 200 }));
    await new Promise((r) => setTimeout(r, 250));
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    const r = await reload(rec.id);
    expect(r).toMatchObject({ e2eStatus: 'FAILED', passed: false });
    expect(detailOf(r, 'async.terminal')).toBe('未在 1800 秒内到达终态');
    expect(r.responseSummary).toBeNull();
  });

  it('CR S-01：查询不会越过截止时间（慢查询被截断后直接结束）', async () => {
    const { rec } = await pendingRecord({ deadlineMs: 300 });
    stub.set(() => ({ ...done(), delayMs: 5_000 }));
    const t0 = Date.now();
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(detailOf(await reload(rec.id), 'async.terminal')).toBe('未在 1800 秒内到达终态');
  });

  it('CR I-01：查询期间凭据被更换，返回成功也结束为“凭据已更换”', async () => {
    const { rec, agentId } = await pendingRecord();
    const agent = await db.agent.findUniqueOrThrow({ where: { id: agentId } });
    stub.set(async () => {
      const c = await db.agentCredential.findUniqueOrThrow({ where: { agentId } });
      await credentials.putCredential(db, credentials.createEnvKeyWrapper(MASTER), {
        developerId: agent.developerId,
        agentId,
        host: '127.0.0.1',
        secret: 'rotated-token-0123456789abcdef',
        expectedRevision: c.revision,
      });
      return done();
    });
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    const r = await reload(rec.id);
    expect(r.passed).toBe(false);
    expect(detailOf(r, 'async.terminal')).toBe('服务凭据已更换，请重新测试');
  });

  it('CR I-01：查询期间同模式新测试落库，返回成功也结束为“已被新的测试取代”', async () => {
    const { rec, agentId } = await pendingRecord();
    stub.set(async () => {
      await db.agentTestRecord.create({
        data: {
          agentId,
          draftRevision: 1,
          mode: 'CONTRACT',
          passed: true,
          durationMs: 1,
          items: [],
          createdById: rec.createdById,
          startedAt: new Date(rec.startedAt.getTime() + 1000),
        },
      });
      return done();
    });
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    expect(detailOf(await reload(rec.id), 'async.terminal')).toBe('已被新的测试取代');
  });

  it('凭据已更换或撤销：不再查询，结束为失败', async () => {
    const { rec } = await pendingRecord();
    await db.agentTestRecord.update({ where: { id: rec.id }, data: { credentialVersion: 99 } });
    stub.set(() => done());
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('failed');
    expect(detailOf(await reload(rec.id), 'async.terminal')).toBe('服务凭据已更换，请重新测试');

    const { rec: rec2, agentId } = await pendingRecord();
    await credentials.revokeCredential(db, agentId);
    expect(await pollAgentTest(deps, rec2.id, 1)).toBe('failed');
    expect(detailOf(await reload(rec2.id), 'async.terminal')).toBe(
      '服务凭据已撤销或不可用，请重新测试',
    );
    expect(stub.requests).toHaveLength(0);
  });

  it('同一 Agent 同模式有更新的测试：结束为“已被新的测试取代”；样例调用不取代契约测试', async () => {
    const { rec, agentId } = await pendingRecord();
    const base = {
      agentId,
      draftRevision: 1,
      passed: true,
      durationMs: 1,
      items: [],
      createdById: rec.createdById,
      startedAt: new Date(rec.startedAt.getTime() + 1000),
    };
    await db.agentTestRecord.create({ data: { ...base, mode: 'SAMPLE' } });
    stub.set(() => taskStatus(INV, 'RUNNING'));
    expect(await pollAgentTest(deps, rec.id, 1)).toBe('running');
    await db.agentTestRecord.create({ data: { ...base, mode: 'CONTRACT' } });
    expect(await pollAgentTest(deps, rec.id, 2)).toBe('failed');
    expect(detailOf(await reload(rec.id), 'async.terminal')).toBe('已被新的测试取代');
    expect(stub.requests).toHaveLength(1);
  });

  it('恢复器补投丢失的端到端查询；已有近期投递时不重复补投', async () => {
    const { rec } = await pendingRecord();
    await db.agentTestRecord.update({
      where: { id: rec.id },
      data: { e2eNextPollAt: new Date(Date.now() - 120_000) },
    });
    const r1 = await recoverOnce(deps);
    expect(r1.retests).toBe(1);
    const ev = await db.outboxEvent.findFirstOrThrow({ where: { topic: 'agent-test-status' } });
    expect(ev.payload).toEqual({ kind: 'agent-test', recordId: rec.id, pollNo: 1 });
    expect(ev.dedupKey.startsWith(`agent-test:${rec.id}:1:rec:`)).toBe(true);
    expect((await recoverOnce(deps)).retests).toBe(0);
  });
});

describe('13 长任务支持：轮询只按执行期限停止', () => {
  it('超过 200 次查询但未到期：继续轮询，不转结果不明', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async', timeoutSeconds: 3600 });
    const ids = await acceptJob(db, a);
    stub.set((req) =>
      req.method === 'POST'
        ? asyncAccepted(req)
        : taskStatus(String(req.body?.invocationId ?? ''), 'RUNNING'),
    );
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
    const inv = (await stateOf(db, ids)).inv!;
    stub.set(() => taskStatus(inv.id, 'RUNNING'));
    await db.agentInvocation.update({ where: { id: inv.id }, data: { pollCount: 250 } });
    expect(await pollInvocation(deps, inv.id, 251)).toBe('running');
    const s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'ACCEPTED', pollCount: 251 });
    // 执行期限按版本超时（3600 秒），不再被 30 分钟截断
    expect(s.inv!.deadline.getTime() - Date.now()).toBeGreaterThan(50 * 60_000);
  });
});
