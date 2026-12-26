import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { platformFeeOf, type WorkflowDefinition } from '@agent-studio/contracts';
import {
  acceptance,
  AcceptanceError,
  createPrismaClient,
  credits,
  failover,
  pricing,
  resetDatabase,
  runs,
} from '@agent-studio/database';
import { evaluateBreaker } from '@agent-studio/service-governance';
import { dispatchNode, loadNode } from '../src/execution/dispatch';
import type { ExecDeps } from '../src/execution/deps';
import { handleFailover } from '../src/execution/failover';
import { advanceWorkflow } from '../src/execution/orchestrator';
import { recoverOnce } from '../src/execution/recovery';
import { pollInvocation } from '../src/execution/status';
import {
  acceptJob,
  acceptTemplate,
  asyncAccepted,
  makeDeps,
  publishAgent,
  type StubRequest,
  startStub,
  stateOf,
  syncOk,
  taskStatus,
} from './exec-fixtures';

const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
let stubA: Awaited<ReturnType<typeof startStub>>;
let stubB: Awaited<ReturnType<typeof startStub>>;
let deps: ExecDeps;
beforeAll(async () => {
  stubA = await startStub();
  stubB = await startStub();
  deps = makeDeps(db, mkdtempSync(path.join(os.tmpdir(), 'worker-failover-')));
});
afterAll(async () => {
  await stubA.close();
  await stubB.close();
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  await pricing.ensureDefaultFeeRule(db);
  stubA.requests.length = 0;
  stubB.requests.length = 0;
  stubA.set(() => ({ status: 401, json: {} }));
  stubB.set((req) => syncOk(req, '新服务的结果'));
});

const posts = (s: typeof stubA) => s.requests.filter((r) => r.method === 'POST');
const eventsOf = async (runId: string) =>
  (await db.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map((e) => e.type);
/** 原服务失败后 Outbox 中待处理的切换任务 */
const failoverJobs = () => db.outboxEvent.findMany({ where: { topic: 'node-failover' } });

/** 原服务 A 失败 → 投递切换任务 → 执行切换任务 */
async function failAndHandle(nodeRunId: string) {
  await dispatchNode(deps, nodeRunId);
  const [job] = await failoverJobs();
  expect(job).toBeDefined();
  const { invocationId } = job!.payload as { invocationId: string };
  return handleFailover(deps, nodeRunId, invocationId);
}

describe('21 REQ-002 故障切换', () => {
  it('结果不明（UNKNOWN）不切换：即使有便宜的兼容服务且允许自动切换', async () => {
    const a = await publishAgent(db, stubA.base, { idempotent: false, timeoutSeconds: 1 });
    await publishAgent(db, stubB.base, { credits: 50 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    stubA.set((req) => ({ ...syncOk(req), delayMs: 2_500 }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('unknown');
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('UNKNOWN_OUTCOME');
    expect(await failoverJobs()).toHaveLength(0);
    expect(await db.switchRequest.count()).toBe(0);
    expect(posts(stubB)).toHaveLength(0);
    // 结果不明计入熔断失败
    expect(
      await db.agentCallOutcome.findUnique({ where: { invocationId: s.inv!.id } }),
    ).toMatchObject({ kind: 'FAILURE', code: 'AGENT_TIMEOUT' });
  });

  it('范围内自动切换：新分配与新调用，原调用保留可查，按实际交付的服务价格结算', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    const b = await publishAgent(db, stubB.base, { credits: 80 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });

    await dispatchNode(deps, ids.nodeRunId);
    // 确定失败后节点暂不结束、Run 仍在执行，等切换任务
    let s = await stateOf(db, ids);
    expect(s.run.status).toBe('RUNNING');
    expect(s.node.status).toBe('RUNNING');
    expect(s.inv).toMatchObject({ status: 'FAILED', errorCode: 'AGENT_AUTH_FAILED' });
    const original = s.inv!.id;

    const [job] = await failoverJobs();
    expect(await handleFailover(deps, ids.nodeRunId, original)).toBe('switched');
    // 重复投递幂等
    expect(await handleFailover(deps, ids.nodeRunId, original)).toBe('skipped');
    expect(job).toBeDefined();

    s = await stateOf(db, ids);
    expect(s.node).toMatchObject({ status: 'READY', switchCount: 1 });
    expect(s.inv).toBeNull();
    const old = await db.agentInvocation.findUniqueOrThrow({ where: { id: original } });
    expect(old).toMatchObject({
      nodeRunId: null,
      replacedNodeRunId: ids.nodeRunId,
      status: 'FAILED',
    });
    const assignments = await db.taskAssignment.findMany({
      where: { runId: ids.runId },
      orderBy: { attempt: 'asc' },
      include: { quoteItem: true },
    });
    expect(assignments.map((x) => [x.agentId, x.status, x.attempt, x.quoteItem.revision])).toEqual([
      [a.agentId, 'REPLACED', 0, 0],
      [b.agentId, 'ACCEPTED', 1, 1],
    ]);
    const consent = await db.dataConsent.findUniqueOrThrow({ where: { runId: ids.runId } });
    expect(
      (consent.recipients as { agentId: string; fields: string[] }[]).map((r) => r.agentId),
    ).toEqual([a.agentId, b.agentId]);
    const switched = await db.runEvent.findFirstOrThrow({
      where: { runId: ids.runId, type: 'node.switched' },
    });
    expect(switched.payload).toMatchObject({
      fromAgentId: a.agentId,
      toAgentId: b.agentId,
      credits: 80,
      errorCode: 'AGENT_AUTH_FAILED',
    });

    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    expect(posts(stubB)).toHaveLength(1);
    expect(posts(stubA)).toHaveLength(1);
    s = await stateOf(db, ids);
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.job.status).toBe('REVIEWING');
    expect(s.node.outputText).toBe('新服务的结果');

    const rule = await pricing.currentFeeRule(db);
    const settle = await acceptance.settlementOf(db, { id: ids.runId, quoteId: s.run.quoteId });
    expect(settle.serviceCredits).toBe(80);
    expect(settle.platformFee).toBe(platformFeeOf(80, rule));
    expect(settle.items[0]).toMatchObject({ agentId: b.agentId, revision: 1 });
    // 原服务不收费：原调用的失败计入其熔断统计
    expect(
      await db.agentCallOutcome.findUnique({ where: { invocationId: original } }),
    ).toMatchObject({ agentId: a.agentId, kind: 'FAILURE' });
  });

  it('超出范围（价格更高）生成确认请求：确认前不调用新服务；确认后补冻结差额再执行', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    const b = await publishAgent(db, stubB.base, { credits: 150 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true, budget: 110 });

    expect(await failAndHandle(ids.nodeRunId)).toBe('requested');
    let s = await stateOf(db, ids);
    expect(s.node.status).toBe('WAITING_CONFIRMATION');
    expect(s.run.status).toBe('RUNNING');
    // 确认前不调用新服务（重复派发也不会）
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('skipped');
    expect(posts(stubB)).toHaveLength(0);

    const [view] = await failover.listSwitchRequests(db, ids.runId);
    const rule = await pricing.currentFeeRule(db);
    const need = 150 + platformFeeOf(150, rule) - 110;
    expect(view).toMatchObject({
      status: 'PENDING',
      reasons: ['PRICE_HIGHER'],
      priceDelta: 50,
      extraHoldCredits: need,
      fields: ['prompt'],
      failure: { errorCode: 'AGENT_AUTH_FAILED' },
    });
    expect(view!.to.agentId).toBe(b.agentId);
    expect(await eventsOf(ids.runId)).toContain('node.switch_requested');

    // 页面上看到的补冻结额与当前计算不一致 → 409，不改变任何状态
    await expect(
      failover.resolveSwitchRequest(db, {
        requestId: view!.id,
        userId: ids.ownerId,
        action: 'confirm',
        expectedExtraHoldCredits: need - 1,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    // 他人不可见
    await expect(
      failover.resolveSwitchRequest(db, {
        requestId: view!.id,
        userId: ids.jobId,
        action: 'confirm',
      }),
    ).rejects.toBeInstanceOf(AcceptanceError);

    const r = await failover.resolveSwitchRequest(db, {
      requestId: view!.id,
      userId: ids.ownerId,
      action: 'confirm',
      expectedExtraHoldCredits: need,
    });
    expect(r.view.status).toBe('CONFIRMED');
    // 幂等：再次确认返回同一结果、不重复补冻结
    const again = await failover.resolveSwitchRequest(db, {
      requestId: view!.id,
      userId: ids.ownerId,
      action: 'confirm',
    });
    expect(again.view.status).toBe('CONFIRMED');
    s = await stateOf(db, ids);
    expect(s.hold.amount).toBe(110 + need);
    expect(await credits.reconcile(db)).toEqual([]);
    expect(
      await db.creditAccount.findUniqueOrThrow({ where: { userId: ids.ownerId } }),
    ).toMatchObject({ available: 1000 - 110 - need, held: 110 + need });

    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    expect(posts(stubB)).toHaveLength(1);
    s = await stateOf(db, ids);
    expect(s.run.status).toBe('SUCCEEDED');
    const settle = await acceptance.settlementOf(db, { id: ids.runId, quoteId: s.run.quoteId });
    expect(settle.total).toBe(110 + need);
  });

  it('拒绝切换 → 节点按原失败处理，冻结全部释放；过期同样按失败处理', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 150 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    expect(await failAndHandle(ids.nodeRunId)).toBe('requested');
    const [view] = await failover.listSwitchRequests(db, ids.runId);
    await failover.resolveSwitchRequest(db, {
      requestId: view!.id,
      userId: ids.ownerId,
      action: 'reject',
    });
    let s = await stateOf(db, ids);
    expect(s.node).toMatchObject({ status: 'FAILED', errorCode: 'AGENT_AUTH_FAILED' });
    expect(s.run.status).toBe('FAILED');
    expect(s.hold.status).toBe('RELEASED');
    // 拒绝后不能再确认
    await expect(
      failover.resolveSwitchRequest(db, {
        requestId: view!.id,
        userId: ids.ownerId,
        action: 'confirm',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(posts(stubB)).toHaveLength(0);

    // 过期：恢复器按原失败处理（下单时未允许自动切换 → 确认请求）
    const a2 = await publishAgent(db, stubA.base);
    const ids2 = await acceptJob(db, a2, { mode: 'AUTO', allowAutoSwitch: false });
    stubA.requests.length = 0;
    await dispatchNode(deps, ids2.nodeRunId);
    const job = (await failoverJobs()).find(
      (j) => (j.payload as { nodeRunId: string }).nodeRunId === ids2.nodeRunId,
    )!;
    expect(
      await handleFailover(
        deps,
        ids2.nodeRunId,
        (job.payload as { invocationId: string }).invocationId,
      ),
    ).toBe('requested');
    await db.switchRequest.updateMany({
      where: { runId: ids2.runId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const report = await recoverOnce(deps);
    expect(report.expiredSwitches).toBe(1);
    s = await stateOf(db, ids2);
    expect(s.run.status).toBe('FAILED');
    expect((await failover.listSwitchRequests(db, ids2.runId))[0]!.status).toBe('EXPIRED');
  });

  it('未允许自动切换、或指定服务的任务：便宜的兼容服务也只发确认请求', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 50 });
    const auto = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: false });
    expect(await failAndHandle(auto.nodeRunId)).toBe('requested');
    expect((await failover.listSwitchRequests(db, auto.runId))[0]!.reasons).toEqual([
      'NOT_AUTHORIZED',
    ]);

    await db.outboxEvent.deleteMany({ where: { topic: 'node-failover' } });
    const pinned = await acceptJob(db, a, { mode: 'AGENT', allowAutoSwitch: true });
    expect(await failAndHandle(pinned.nodeRunId)).toBe('requested');
    expect((await failover.listSwitchRequests(db, pinned.runId))[0]!.reasons).toEqual([
      'USER_SELECTED_AGENT',
    ]);
  });

  it('数据政策更宽松也需要确认', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 50, dataPolicy: 'retain-logs-30d' });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    expect(await failAndHandle(ids.nodeRunId)).toBe('requested');
    expect((await failover.listSwitchRequests(db, ids.runId))[0]!.reasons).toEqual([
      'DATA_POLICY_WIDER',
    ]);
  });

  it('取消执行时作废待确认请求；没有备选服务时直接按原失败处理（不投递切换任务）', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 150 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    expect(await failAndHandle(ids.nodeRunId)).toBe('requested');
    const end = await db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, ids.runId))!;
      await runs.transition(tx, 'run', run.id, 'CANCEL_REQUESTED', {
        cancelRequestedAt: new Date(),
      });
      return runs.cancelRun(tx, { ...run, status: 'CANCEL_REQUESTED' });
    });
    expect(end).toBe('CANCELLED');
    const [req] = await failover.listSwitchRequests(db, ids.runId);
    expect(req!.status).toBe('CANCELLED');
    expect((await stateOf(db, ids)).node.status).toBe('CANCELLED');

    await resetDatabase(db);
    await pricing.ensureDefaultFeeRule(db);
    const solo = await publishAgent(db, stubA.base);
    const ids2 = await acceptJob(db, solo, { mode: 'AUTO', allowAutoSwitch: true });
    expect(await dispatchNode(deps, ids2.nodeRunId)).toBe('failed');
    expect(await failoverJobs()).toHaveLength(0);
    expect((await stateOf(db, ids2)).run.status).toBe('FAILED');
  });

  it('每个节点最多切换 2 次；输入被拒等用户原因不切换', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    const b = await publishAgent(db, stubB.base, { credits: 90 });
    const c = await publishAgent(db, stubB.base, { credits: 80 });
    const d = await publishAgent(db, stubB.base, { credits: 70 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    stubB.set(() => ({ status: 401, json: {} }));
    expect(await failAndHandle(ids.nodeRunId)).toBe('switched');
    // 第二个服务同样确定失败 → 再切换一次
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('failed');
    let inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodeRunId } });
    expect(await handleFailover(deps, ids.nodeRunId, inv.id)).toBe('switched');
    // 已切换 2 次：第三次失败不再投递切换任务，直接失败
    const before = (await failoverJobs()).length;
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('failed');
    expect(await failoverJobs()).toHaveLength(before);
    inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodeRunId } });
    expect(inv.status).toBe('FAILED');
    expect((await stateOf(db, ids)).run.status).toBe('FAILED');
    const node = await db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodeRunId } });
    expect(node.switchCount).toBe(2);
    expect(await db.agentInvocation.count({ where: { replacedNodeRunId: ids.nodeRunId } })).toBe(2);
    void [b, c, d];

    await resetDatabase(db);
    await pricing.ensureDefaultFeeRule(db);
    const a2 = await publishAgent(db, stubA.base);
    await publishAgent(db, stubB.base, { credits: 50 });
    const ids2 = await acceptJob(db, a2, { mode: 'AUTO', allowAutoSwitch: true });
    stubA.set(() => ({ status: 422, json: {} }));
    await dispatchNode(deps, ids2.nodeRunId);
    expect(await failoverJobs()).toHaveLength(0);
    expect((await stateOf(db, ids2)).run.status).toBe('FAILED');
  });

  it('熔断中的服务：派发前确定未发出（AGENT_CIRCUIT_OPEN），可触发切换', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 80 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    await db.agentBreaker.create({
      data: {
        agentId: a.agentId,
        state: 'OPEN',
        openUntil: new Date(Date.now() + 60_000),
        reason: '测试',
      },
    });
    expect(await failAndHandle(ids.nodeRunId)).toBe('switched');
    expect(posts(stubA)).toHaveLength(0);
    const old = await db.agentInvocation.findFirstOrThrow({
      where: { replacedNodeRunId: ids.nodeRunId },
    });
    expect(old.errorCode).toBe('AGENT_CIRCUIT_OPEN');
    // 熔断本身不计入熔断统计
    expect(await db.agentCallOutcome.findUnique({ where: { invocationId: old.id } })).toMatchObject(
      { kind: 'IGNORED' },
    );
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
  });
});

/** 代替队列：按主题执行待投递的 Outbox（推进、派发、切换），直到没有可处理的事件 */
async function drive(max = 30) {
  for (let i = 0; i < max; i++) {
    const batch = await db.outboxEvent.findMany({
      where: {
        status: 'PENDING',
        topic: { in: ['workflow-control', 'agent-dispatch', 'node-failover'] },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (batch.length === 0) return;
    await db.outboxEvent.updateMany({
      where: { id: { in: batch.map((b) => b.id) } },
      data: { status: 'SENT', sentAt: new Date() },
    });
    for (const e of batch) {
      const p = e.payload as { runId?: string; nodeRunId?: string; invocationId?: string };
      if (e.topic === 'workflow-control') await advanceWorkflow(deps, p.runId!);
      else if (e.topic === 'agent-dispatch') await dispatchNode(deps, p.nodeRunId!);
      else await handleFailover(deps, p.nodeRunId!, p.invocationId!);
    }
  }
  throw new Error('drive 未收敛');
}

const agentNode = (id: string, inputMapping: Record<string, unknown>) => ({
  id,
  type: 'agent' as const,
  position: { x: 0, y: 0 },
  data: { capabilityId: 'text.copywrite', required: true, attachments: false, inputMapping },
});
const plain = (id: string, type: 'start' | 'end') => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data: {},
});
/** start → a → b → end：b 的 prompt 取 a 的输出文本 */
const chain = {
  schemaVersion: 1,
  name: '切换测试',
  nodes: [
    plain('start', 'start'),
    agentNode('a', { prompt: { literal: 'a|写文案' } }),
    agentNode('b', { prompt: 'nodes.a.output.text' }),
    plain('end', 'end'),
  ],
  edges: [
    { id: 'e0', source: 'start', target: 'a' },
    { id: 'e1', source: 'a', target: 'b' },
    { id: 'e2', source: 'b', target: 'end' },
  ],
} as unknown as WorkflowDefinition;

describe('21 REQ-002 模板任务的故障切换', () => {
  it('节点等待确认时编排器不收尾、不派发下游；确认后新服务执行该节点，Run 成功', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    const b = await publishAgent(db, stubB.base, { credits: 80 });
    // a 节点成功，b 节点（输入是 a 的输出）被原服务以 401 拒绝
    stubA.set((req: StubRequest) =>
      String((req.body!.input as { prompt?: string }).prompt).startsWith('a|')
        ? syncOk(req, '上游文案')
        : { status: 401, json: {} },
    );
    const ids = await acceptTemplate(db, a, chain, { allowAutoSwitch: false });
    await drive();
    let nodes = await db.nodeRun.findMany({ where: { runId: ids.runId } });
    const byKey = Object.fromEntries(nodes.map((n) => [n.nodeKey, n]));
    expect(byKey.a!.status).toBe('SUCCEEDED');
    expect(byKey.b!.status).toBe('WAITING_CONFIRMATION');
    let run = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(run).toMatchObject({ status: 'RUNNING', errorCode: null });
    // 再次推进：仍在等待，不收尾
    expect(await advanceWorkflow(deps, ids.runId)).toBe('waiting');
    expect(posts(stubB)).toHaveLength(0);

    const [req] = await failover.listSwitchRequests(db, ids.runId);
    expect(req).toMatchObject({ nodeId: 'b', reasons: ['NOT_AUTHORIZED'], extraHoldCredits: 0 });
    await failover.resolveSwitchRequest(db, {
      requestId: req!.id,
      userId: ids.ownerId,
      action: 'confirm',
      expectedExtraHoldCredits: 0,
    });
    await drive();
    expect(posts(stubB)).toHaveLength(1);
    // 新服务收到与原服务相同的冻结输入
    expect(posts(stubB)[0]!.body!.input).toEqual({ prompt: '上游文案' });
    run = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(run.status).toBe('SUCCEEDED');
    nodes = await db.nodeRun.findMany({ where: { runId: ids.runId } });
    expect(nodes.find((n) => n.nodeKey === 'b')).toMatchObject({
      status: 'SUCCEEDED',
      switchCount: 1,
    });
    const consent = await db.dataConsent.findUniqueOrThrow({ where: { runId: ids.runId } });
    expect(
      (consent.recipients as { agentId: string; nodeId: string }[]).filter((r) => r.nodeId === 'b'),
    ).toMatchObject([{ agentId: a.agentId }, { agentId: b.agentId }]);
    const settle = await acceptance.settlementOf(db, { id: ids.runId, quoteId: run.quoteId });
    expect(settle.serviceCredits).toBe(180);
  });

  it('其他必需节点失败（失败中）时，等待确认的节点停止、请求作废', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 80 });
    stubA.set(() => ({ status: 401, json: {} }));
    const ids = await acceptTemplate(db, a, chain, { allowAutoSwitch: false, maxMs: 2500 });
    await drive();
    const nodeA = await db.nodeRun.findFirstOrThrow({ where: { runId: ids.runId, nodeKey: 'a' } });
    expect(nodeA.status).toBe('WAITING_CONFIRMATION');
    const [pending] = await failover.listSwitchRequests(db, ids.runId);
    // 确认请求的有效期不超过工作流总期限
    const run0 = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(new Date(pending!.expiresAt).getTime()).toBe(run0.deadlineAt!.getTime());
    // 总期限已到：编排器中止，等待确认的节点停止
    await new Promise((r) =>
      setTimeout(r, Math.max(0, run0.deadlineAt!.getTime() - Date.now() + 50)),
    );
    await advanceWorkflow(deps, ids.runId);
    const [req] = await failover.listSwitchRequests(db, ids.runId);
    expect(req!.status).toBe('CANCELLED');
    const run = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(run.status).toBe('FAILED');
    expect(run.errorCode).toBe('WORKFLOW_TIMEOUT');
  });
});

/** start → a、b 并行 → end：两个节点互不依赖 */
const parallel = {
  schemaVersion: 1,
  name: '并行切换测试',
  nodes: [
    plain('start', 'start'),
    agentNode('a', { prompt: { literal: 'a|写文案' } }),
    agentNode('b', { prompt: { literal: 'b|写文案' } }),
    plain('end', 'end'),
  ],
  edges: [
    { id: 'e0', source: 'start', target: 'a' },
    { id: 'e1', source: 'start', target: 'b' },
    { id: 'e2', source: 'a', target: 'end' },
    { id: 'e3', source: 'b', target: 'end' },
  ],
} as unknown as WorkflowDefinition;

describe('21 CR 第 1 轮回归', () => {
  it('S-01：切换前读到旧分配的过期派发不会为原服务建调用、不会再次调用原服务', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 80 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    // 第二个派发任务在切换前读到节点（原分配 A、尚无调用）
    const stale = await loadNode(deps, ids.nodeRunId);
    expect(await failAndHandle(ids.nodeRunId)).toBe('switched');
    let used = false;
    const nodeRun = new Proxy(db.nodeRun, {
      get(t, p, r) {
        if (p === 'findUnique' && !used) {
          used = true;
          return async () => stale;
        }
        return Reflect.get(t, p, r);
      },
    });
    const staleDb = new Proxy(db, {
      get(t, p, r) {
        if (p === 'nodeRun') return nodeRun;
        const v = Reflect.get(t, p, r);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    expect(await dispatchNode({ ...deps, db: staleDb as typeof db }, ids.nodeRunId)).toBe(
      'skipped',
    );
    expect(used).toBe(true);
    expect(posts(stubA)).toHaveLength(1);
    expect(await db.agentInvocation.count({ where: { agentId: a.agentId } })).toBe(1);
    // 正常派发调用新服务
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    expect(posts(stubB)).toHaveLength(1);
  });

  it('S-02：异步受理后轮询到确定失败 → Run 回到执行中并切换到新服务', async () => {
    const a = await publishAgent(db, stubA.base, {
      credits: 100,
      mode: 'async',
      timeoutSeconds: 600,
    });
    await publishAgent(db, stubB.base, { credits: 80 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    let invA = '';
    stubA.set((req) =>
      req.method === 'POST'
        ? asyncAccepted(req)
        : taskStatus(invA, 'FAILED', {
            error: { code: 'X', message: '模型失败', retryable: false },
          }),
    );
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
    let s = await stateOf(db, ids);
    invA = s.inv!.id;
    expect(s.run.status).toBe('WAITING_EXTERNAL');
    await pollInvocation(deps, invA, 1);
    s = await stateOf(db, ids);
    expect(s.inv).toMatchObject({ status: 'FAILED', errorCode: 'AGENT_TASK_FAILED' });
    expect(s.run.status).toBe('RUNNING');
    expect(s.node.status).toBe('WAITING_EXTERNAL');
    expect(await handleFailover(deps, ids.nodeRunId, invA)).toBe('switched');
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    s = await stateOf(db, ids);
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.node.outputText).toBe('新服务的结果');
  });

  it('S-03：两个节点同时等待确认，先确认一个后另一个的补冻结额实时更新，按旧金额确认返回 409', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 130 });
    stubA.set(() => ({ status: 401, json: {} }));
    const rule = await pricing.currentFeeRule(db);
    const budget = 230 + platformFeeOf(230, rule) - 1;
    const ids = await acceptTemplate(db, a, parallel, { allowAutoSwitch: false, budget });
    await drive();
    const pending = await failover.listSwitchRequests(db, ids.runId);
    expect(pending.map((r) => r.status)).toEqual(['PENDING', 'PENDING']);
    const first = 230 + platformFeeOf(230, rule) - budget;
    expect(pending.map((r) => r.extraHoldCredits)).toEqual([first, first]);
    await failover.resolveSwitchRequest(db, {
      requestId: pending[0]!.id,
      userId: ids.ownerId,
      action: 'confirm',
      expectedExtraHoldCredits: first,
    });
    const second = 260 + platformFeeOf(260, rule) - (budget + first);
    const [, now2] = await failover.listSwitchRequests(db, ids.runId);
    expect(now2!.extraHoldCredits).toBe(second);
    // 按旧金额确认 → 409；不带金额确认 → 409
    for (const expected of [first, undefined])
      await expect(
        failover.resolveSwitchRequest(db, {
          requestId: now2!.id,
          userId: ids.ownerId,
          action: 'confirm',
          expectedExtraHoldCredits: expected,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    const r = await failover.resolveSwitchRequest(db, {
      requestId: now2!.id,
      userId: ids.ownerId,
      action: 'confirm',
      expectedExtraHoldCredits: second,
    });
    expect(r.view).toMatchObject({ status: 'CONFIRMED', extraHoldCredits: second });
    const hold = await db.creditHold.findFirstOrThrow({ where: { runId: ids.runId } });
    expect(hold.amount).toBe(260 + platformFeeOf(260, rule));
    expect(await credits.reconcile(db)).toEqual([]);
  });

  it('S-04：切换后交付被拒绝重做：按当前分配重建（不复制被替换的分配），冻结按实际服务价格', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    const b = await publishAgent(db, stubB.base, { credits: 150 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true, budget: 1000 });
    expect(await failAndHandle(ids.nodeRunId)).toBe('requested');
    const [req] = await failover.listSwitchRequests(db, ids.runId);
    await failover.resolveSwitchRequest(db, {
      requestId: req!.id,
      userId: ids.ownerId,
      action: 'confirm',
      expectedExtraHoldCredits: req!.extraHoldCredits,
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('succeeded');
    // 原服务停用也不影响按新服务重做
    await db.agent.update({ where: { id: a.agentId }, data: { status: 'PAUSED' } });
    const rule = await pricing.currentFeeRule(db);
    const expected = 150 + platformFeeOf(150, rule);
    const old = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(await acceptance.redoQuoteTotal(db, old)).toBe(expected);
    expect(await acceptance.redoBlockedReason(db, ids.runId, ids.ownerId)).toBeNull();
    const redo = await db.$transaction(async (tx) => {
      const job = (await acceptance.lockJob(tx, ids.jobId))!;
      const c = await acceptance.rejectReview(tx, job, {
        reason: '成果与需求不符，需要重做',
        maxRedo: 2,
      });
      return acceptance.createRedoRun(tx, job, { caseId: c.id });
    });
    expect(redo.heldCredits).toBe(expected);
    const assignments = await db.taskAssignment.findMany({ where: { runId: redo.runId } });
    expect(assignments.map((x) => x.agentId)).toEqual([b.agentId]);
  });

  it('S-05：半开探测调用在取消时转为结果不明，同事务记入熔断失败 → 重新熔断并翻倍冷却；漏记时评估按终态补记', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    const ids = await acceptJob(db, a);
    stubA.set(() => ({ status: 429, headers: { 'retry-after': '30' }, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const inv = (await stateOf(db, ids)).inv!;
    expect(inv).toMatchObject({ status: 'RETRY_WAIT', mayHaveExecuted: true });
    await db.agentBreaker.create({
      data: {
        agentId: a.agentId,
        state: 'HALF_OPEN',
        probeInvocationId: inv.id,
        closedAt: new Date(0),
      },
    });
    await db.$transaction(async (tx) => runs.cancelRun(tx, (await runs.lockRun(tx, ids.runId))!));
    expect((await db.agentInvocation.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe(
      'UNKNOWN',
    );
    expect(await db.agentCallOutcome.findUnique({ where: { invocationId: inv.id } })).toMatchObject(
      {
        kind: 'FAILURE',
        code: 'CANCEL_OUTCOME_UNKNOWN',
      },
    );
    expect(await evaluateBreaker(db, a.agentId)).toBe('OPEN');
    expect(
      await db.agentBreaker.findUniqueOrThrow({ where: { agentId: a.agentId } }),
    ).toMatchObject({
      probeInvocationId: null,
      cooldownMs: 240_000,
    });

    // 历史数据漏记：探测调用已终态却没有结果记录，评估按终态补记并收尾
    await db.agentCallOutcome.deleteMany({ where: { invocationId: inv.id } });
    await db.agentBreaker.update({
      where: { agentId: a.agentId },
      data: { state: 'HALF_OPEN', probeInvocationId: inv.id, openUntil: null },
    });
    expect(await evaluateBreaker(db, a.agentId)).toBe('OPEN');
    expect(await db.agentCallOutcome.findUnique({ where: { invocationId: inv.id } })).toMatchObject(
      {
        kind: 'FAILURE',
      },
    );
  });

  it('M-01：确认前新服务进入熔断 → 409，请求保持待确认，不补冻结、不切换', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    const b = await publishAgent(db, stubB.base, { credits: 150 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true, budget: 110 });
    expect(await failAndHandle(ids.nodeRunId)).toBe('requested');
    const [req] = await failover.listSwitchRequests(db, ids.runId);
    await db.agentBreaker.create({
      data: { agentId: b.agentId, state: 'OPEN', openUntil: new Date(Date.now() + 60_000) },
    });
    await expect(
      failover.resolveSwitchRequest(db, {
        requestId: req!.id,
        userId: ids.ownerId,
        action: 'confirm',
        expectedExtraHoldCredits: req!.extraHoldCredits,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const s = await stateOf(db, ids);
    expect(s.node).toMatchObject({ status: 'WAITING_CONFIRMATION', switchCount: 0 });
    expect(s.hold.amount).toBe(110);
    expect((await failover.listSwitchRequests(db, ids.runId))[0]!.status).toBe('PENDING');
  });

  it('M-02：切换前后的重试去重键按调用区分，新服务的重试任务能正常投递', async () => {
    const a = await publishAgent(db, stubA.base, { credits: 100 });
    await publishAgent(db, stubB.base, { credits: 80 });
    const ids = await acceptJob(db, a, { mode: 'AUTO', allowAutoSwitch: true });
    let n = 0;
    stubA.set(() => (++n === 1 ? { status: 503, json: {} } : { status: 401, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    await db.agentInvocation.updateMany({
      where: { nodeRunId: ids.nodeRunId },
      // 模拟“确定未送达”的重试（例如连接被拒）：之后的 401 才是确定未执行，可以切换
      data: { nextRetryAt: new Date(Date.now() - 1), mayHaveExecuted: false },
    });
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('failed');
    // 原调用第 1 次重试的去重键已占用（旧格式下与新服务第 1 次重试同键）
    expect(
      await db.outboxEvent.count({ where: { topic: 'agent-dispatch', delayMs: { gt: 0 } } }),
    ).toBe(1);
    const [job] = await failoverJobs();
    expect(
      await handleFailover(
        deps,
        ids.nodeRunId,
        (job!.payload as { invocationId: string }).invocationId,
      ),
    ).toBe('switched');
    stubB.set(() => ({ status: 503, json: {} }));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('retry');
    const invB = (await stateOf(db, ids)).inv!;
    expect(
      await db.outboxEvent.count({
        where: { dedupKey: `dispatch:${ids.nodeRunId}:i${invB.id}:a2` },
      }),
    ).toBe(1);
  });
});
