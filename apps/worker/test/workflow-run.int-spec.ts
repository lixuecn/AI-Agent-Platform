import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAttachmentSignature, artifactUrlKey } from '@agent-studio/agent-runtime';
import {
  COPY_IMAGE_TEMPLATE,
  JOB_LIMITS,
  type WorkflowControlJobData,
  type WorkflowDefinition,
} from '@agent-studio/contracts';
import {
  acceptance,
  createPrismaClient,
  type Prisma,
  reconciliations,
  resetDatabase,
  runs,
} from '@agent-studio/database';
import { ingestArtifacts } from '../src/execution/artifacts';
import { markUncertain } from '../src/execution/finalize';
import type { ExecDeps } from '../src/execution/deps';
import { dispatchNode } from '../src/execution/dispatch';
import { advanceWorkflow } from '../src/execution/orchestrator';
import { applyReconcile } from '../src/execution/reconcile';
import { recoverOnce } from '../src/execution/recovery';
import {
  acceptTemplate,
  MASTER,
  makeDeps,
  publishAgent,
  startStub,
  type StubRequest,
  syncOk,
} from './exec-fixtures';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const CAPS = ['text.research', 'text.analysis', 'text.copywrite', 'image.generate', 'text.review'];

const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
let stub: Awaited<ReturnType<typeof startStub>>;
let deps: ExecDeps;
let files: http.Server;
let fileBase: string;

beforeAll(async () => {
  stub = await startStub();
  deps = makeDeps(db, mkdtempSync(path.join(os.tmpdir(), 'worker-wf-')));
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
  storageReads.count = 0;
});

const posts = () => stub.requests.filter((r) => r.method === 'POST');
/** 请求属于哪个节点：测试工作流里每个节点的 prompt 带节点标记 */
const nodeOf = (req: StubRequest) => {
  const input = req.body!.input as { prompt?: string };
  return String(input.prompt ?? '').split('|')[0]!;
};
const eventsOf = async (runId: string) =>
  (await db.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map((e) => ({
    type: e.type,
    nodeId: (e.payload as { nodeId?: string }).nodeId,
  }));
const nodesOf = async (runId: string) =>
  Object.fromEntries(
    (await db.nodeRun.findMany({ where: { runId }, include: { invocation: true } })).map((n) => [
      n.nodeKey,
      n,
    ]),
  );

/**
 * 代替队列的驱动：取出待投递的 Outbox，按主题执行。同一批派发并发执行（模拟多个 Worker），
 * 推进按顺序执行；直到没有可处理的事件。返回处理的推进次数。
 */
async function drive(max = 50) {
  let advances = 0;
  for (let i = 0; i < max; i++) {
    const batch = await db.outboxEvent.findMany({
      where: {
        status: 'PENDING',
        topic: { in: ['workflow-control', 'agent-dispatch', 'artifact-ingest'] },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (batch.length === 0) return advances;
    await db.outboxEvent.updateMany({
      where: { id: { in: batch.map((b) => b.id) } },
      data: { status: 'SENT', sentAt: new Date() },
    });
    for (const e of batch.filter((b) => b.topic === 'workflow-control')) {
      advances += 1;
      await advanceWorkflow(deps, (e.payload as WorkflowControlJobData).runId);
    }
    await Promise.all(
      batch
        .filter((b) => b.topic === 'agent-dispatch')
        .map((e) => dispatchNode(deps, (e.payload as { nodeRunId: string }).nodeRunId)),
    );
    for (const e of batch.filter((b) => b.topic === 'artifact-ingest'))
      await ingestArtifacts(deps, (e.payload as { nodeRunId: string }).nodeRunId);
  }
  throw new Error('drive 未收敛');
}

type AgentData = {
  label?: string;
  capabilityId: string;
  required?: boolean;
  attachments?: boolean;
  inputMapping: Record<string, unknown>;
  timeoutSeconds?: number;
};
const agentNode = (id: string, data: AgentData) => ({
  id,
  type: 'agent' as const,
  position: { x: 0, y: 0 },
  data: { required: true, attachments: false, ...data },
});
const node = (id: string, type: 'start' | 'end' | 'parallel' | 'merge') => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data: {},
});
const edges = (...pairs: [string, string][]) =>
  pairs.map(([source, target], i) => ({ id: `e${i}`, source, target }));
const def = (nodes: unknown[], e: ReturnType<typeof edges>) =>
  ({ schemaVersion: 1, name: '测试', nodes, edges: e }) as unknown as WorkflowDefinition;

/** a → b 串行：b 的 prompt 由上游文本拼接 */
const chain = (
  bMapping: Record<string, unknown> = { prompt: 'nodes.a.output.text' },
  aRequired = true,
) =>
  def(
    [
      node('start', 'start'),
      agentNode('a', {
        capabilityId: 'text.copywrite',
        required: aRequired,
        inputMapping: { prompt: { literal: 'a|写文案' } },
      }),
      agentNode('b', { capabilityId: 'image.generate', inputMapping: bMapping }),
      node('end', 'end'),
    ],
    edges(['start', 'a'], ['a', 'b'], ['b', 'end']),
  );

/** start → fork → p ∥ q → join → j → end（p、q、j 都必需） */
const parallel = () =>
  def(
    [
      node('start', 'start'),
      node('fork', 'parallel'),
      agentNode('p', {
        capabilityId: 'text.research',
        inputMapping: { prompt: { literal: 'p|调研' } },
      }),
      agentNode('q', {
        capabilityId: 'text.analysis',
        inputMapping: { prompt: { literal: 'q|竞品' } },
      }),
      node('join', 'merge'),
      agentNode('j', {
        capabilityId: 'text.copywrite',
        inputMapping: {
          prompt: { literal: 'j|文案' },
          a: 'nodes.p.output.text',
          b: 'nodes.q.output.text',
        },
      }),
      node('end', 'end'),
    ],
    edges(
      ['start', 'fork'],
      ['fork', 'p'],
      ['fork', 'q'],
      ['p', 'join'],
      ['q', 'join'],
      ['join', 'j'],
      ['j', 'end'],
    ),
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 等待节点的调用进入指定状态 */
async function waitInv(nodeRunId: string, status: string, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const inv = await db.agentInvocation.findUnique({ where: { nodeRunId } });
    if (inv?.status === status) return inv;
    await sleep(25);
  }
  throw new Error(`调用未进入 ${status}`);
}
/** 模拟 Worker 中断：占用租约过期（恢复器据此核对） */
async function expireLease(nodeRunId: string) {
  const inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId } });
  await db.$executeRaw`UPDATE service_leases SET expires_at = now() - interval '1 minute' WHERE invocation_id = ${inv.id}`;
}

/** 等待重试的调用立即到期 */
async function due(nodeRunId: string) {
  await db.agentInvocation.update({
    where: { nodeRunId },
    data: { nextRetryAt: new Date(Date.now() - 1) },
  });
}
/** 事件序号连续，且等于 Run 记录的最后序号 */
async function expectContiguousSeq(runId: string) {
  const seqs = (await db.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map(
    (e) => Number(e.seq),
  );
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
  expect(Number(run.lastEventSeq)).toBe(seqs.length);
}
/** 对象存储读取持续失败；reads 记录读取次数（R4-S01：断言收尾不访问对象存储） */
const storageReads = { count: 0 };
const brokenStorage = (): ExecDeps => ({
  ...deps,
  storage: {
    ...deps.storage,
    get: async () => {
      storageReads.count += 1;
      throw new Error('storage down');
    },
  } as ExecDeps['storage'],
});
/** 上游返回文本与一个图片产物 */
const withImage = (req: StubRequest, text: string) => ({
  status: 200,
  json: {
    protocolVersion: 'marketplace-http-v1',
    invocationId: req.body!.invocationId,
    status: 'SUCCEEDED',
    output: {
      text,
      artifacts: [
        { type: 'image', mimeType: 'image/png', url: `${fileBase}/cat.png`, name: 'cat.png' },
      ],
    },
  },
});

/** 某分支的进行中调用直接转结果不明（与派发/恢复器调用的同一收尾函数） */
async function uncertainNow(runId: string, nodeRunId: string, nodeKey: string) {
  const inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId } });
  await db.$transaction(async (tx) => {
    const r = await runs.lockRun(tx, runId);
    expect(
      await markUncertain(
        tx,
        r!,
        { id: inv.id, nodeRunId, nodeKey, leaseFence: inv.leaseFence },
        { class: 'UNKNOWN', code: 'AGENT_NETWORK_ERROR', message: '连接中断，结果不明' },
        { status: 'SENT' },
      ),
    ).toBe(true);
  });
}

describe('15 REQ-004 串行与并行执行', () => {
  it('内置模板 文案→图片：上游成功后下游才派发、下游输入 = 上游输出文本、Run 成功待验收', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, COPY_IMAGE_TEMPLATE.definition, {
      input: { prompt: '咖啡' },
    });
    stub.set((req) =>
      syncOk(
        req,
        (req.body!.input as { prompt: string }).prompt === '咖啡' ? '文案：清晨咖啡' : '图',
      ),
    );
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.copy!.status).toBe('SUCCEEDED');
    expect(ns.image!.status).toBe('SUCCEEDED');
    // 严格先后：上游完成之后下游才发出调用
    expect(ns.image!.invocation!.sentAt!.getTime()).toBeGreaterThanOrEqual(
      ns.copy!.finishedAt!.getTime(),
    );
    expect(ns.image!.startedAt!.getTime()).toBeGreaterThan(ns.copy!.startedAt!.getTime());
    expect(posts().map((r) => r.body!.input)).toEqual([
      { prompt: '咖啡' },
      { prompt: '文案：清晨咖啡' },
    ]);
    // 输入冻结在节点上（重试发送同一请求体）
    expect(ns.image!.input).toEqual({ prompt: '文案：清晨咖啡' });
    const run = await db.run.findUniqueOrThrow({
      where: { id: ids.runId },
      include: { job: true },
    });
    expect(run.status).toBe('SUCCEEDED');
    expect(run.job.status).toBe('REVIEWING');
    const ev = (await eventsOf(ids.runId)).map((e) => `${e.type}:${e.nodeId ?? ''}`);
    expect(ev.indexOf('node.completed:copy')).toBeGreaterThan(-1);
    expect(ev.indexOf('node.ready:image')).toBeGreaterThan(ev.indexOf('node.completed:copy'));
    expect(ev.at(-1)).toMatch(/^run\.succeeded/);
  });

  it('并行分支同时执行（时间段重叠），汇聚节点在两个分支都成功后才开始', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const wf = def(
      [
        node('start', 'start'),
        node('fork', 'parallel'),
        agentNode('r', {
          capabilityId: 'text.research',
          inputMapping: { prompt: { literal: 'r|调研' } },
        }),
        agentNode('c', {
          capabilityId: 'text.analysis',
          inputMapping: { prompt: { literal: 'c|竞品' } },
        }),
        node('join', 'merge'),
        agentNode('w', {
          capabilityId: 'text.copywrite',
          inputMapping: {
            prompt: { literal: 'w|文案' },
            research: 'nodes.r.output.text',
            rival: 'nodes.c.output.text',
          },
        }),
        node('end', 'end'),
      ],
      edges(
        ['start', 'fork'],
        ['fork', 'r'],
        ['fork', 'c'],
        ['r', 'join'],
        ['c', 'join'],
        ['join', 'w'],
        ['w', 'end'],
      ),
    );
    const ids = await acceptTemplate(db, a, wf);
    const seen: { node: string; at: number; done?: number }[] = [];
    stub.set((req) => {
      const n = nodeOf(req);
      seen.push({ node: n, at: Date.now() });
      return { ...syncOk(req, `${n} 结果`), delayMs: 300 };
    });
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(Object.values(ns).map((n) => n.status)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED']);
    const [r, c, w] = [ns.r!, ns.c!, ns.w!];
    // 时间段重叠：两个分支都在对方结束前开始
    expect(r.startedAt!.getTime()).toBeLessThan(c.finishedAt!.getTime());
    expect(c.startedAt!.getTime()).toBeLessThan(r.finishedAt!.getTime());
    expect(w.startedAt!.getTime()).toBeGreaterThanOrEqual(
      Math.max(r.finishedAt!.getTime(), c.finishedAt!.getTime()),
    );
    expect(
      seen
        .map((s) => s.node)
        .slice(0, 2)
        .sort(),
    ).toEqual(['c', 'r']);
    expect(posts().at(-1)!.body!.input).toEqual({
      prompt: 'w|文案',
      research: 'r 结果',
      rival: 'c 结果',
    });
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('SUCCEEDED');
  });
});

describe('15 REQ-004.03 失败语义', () => {
  it('必需节点确定失败：下游 SKIPPED（不派发）、Run FAILED、冻结全部释放', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain());
    stub.set(() => ({ status: 401, json: {} }));
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('FAILED');
    expect(ns.b!.status).toBe('SKIPPED');
    expect(ns.b!.invocation).toBeNull();
    expect(posts()).toHaveLength(1);
    const run = await db.run.findUniqueOrThrow({
      where: { id: ids.runId },
      include: { job: true },
    });
    expect(run).toMatchObject({ status: 'FAILED', errorCode: 'AGENT_AUTH_FAILED' });
    expect(run.job.status).toBe('FAILED');
    const hold = await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } });
    expect(hold.status).toBe('RELEASED');
    const ev = await eventsOf(ids.runId);
    expect(ev).toContainEqual({ type: 'node.skipped', nodeId: 'b' });
  });

  it('可选节点失败不阻断：下游使用默认值继续，Run 成功', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(
      db,
      a,
      chain(
        { prompt: { literal: 'b|配图' }, extra: { path: 'nodes.a.output.text', default: '无' } },
        false,
      ),
    );
    stub.set((req) => (nodeOf(req) === 'a' ? { status: 401, json: {} } : syncOk(req, '图')));
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('FAILED');
    expect(ns.b!.status).toBe('SUCCEEDED');
    expect(posts().at(-1)!.body!.input).toEqual({ prompt: 'b|配图', extra: '无' });
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('SUCCEEDED');
  });

  it('映射无法解析（上游输出不是 JSON）：下游节点 MAPPING_UNRESOLVED、不派发、Run 失败', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain({ prompt: 'nodes.a.output.json.title' }));
    stub.set((req) => syncOk(req, '不是 JSON'));
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('SUCCEEDED');
    expect(ns.b).toMatchObject({
      status: 'FAILED',
      errorCode: 'MAPPING_UNRESOLVED',
      invocation: null,
    });
    expect(posts()).toHaveLength(1);
    expect(await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'MAPPING_UNRESOLVED',
    });
  });

  it('上游 JSON 字段映射成功；不符合下游输入格式 → INPUT_INVALID', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ok = await acceptTemplate(db, a, chain({ prompt: 'nodes.a.output.json.title' }));
    stub.set((req) => syncOk(req, nodeOf(req) === 'a' ? '{"title":"标题","n":1}' : '图'));
    await drive();
    expect(posts().at(-1)!.body!.input).toEqual({ prompt: '标题' });
    expect((await db.run.findUniqueOrThrow({ where: { id: ok.runId } })).status).toBe('SUCCEEDED');

    stub.requests.length = 0;
    const bad = await acceptTemplate(db, a, chain({ prompt: 'nodes.a.output.json.n' }));
    await drive();
    const ns = await nodesOf(bad.runId);
    expect(ns.b).toMatchObject({ status: 'FAILED', errorCode: 'INPUT_INVALID' });
    expect(posts()).toHaveLength(1);
  });

  it('总期限已到：未开始的节点停止派发（CANCELLED），Run 以 WORKFLOW_TIMEOUT 失败；总期限不可修改', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    // 总期限 1.5 秒（上限截断）
    const ids = await acceptTemplate(db, a, chain(), { maxMs: 1500 });
    stub.set((req) => syncOk(req, '文案'));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('succeeded');
    // 调用期限不超过工作流总期限
    const run0 = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    const inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodes.a! } });
    expect(inv.deadline.getTime()).toBeLessThanOrEqual(run0.deadlineAt!.getTime());
    // 冻结：总期限写入后不可修改（CR S-02）
    await expect(
      db.run.update({ where: { id: ids.runId }, data: { deadlineAt: new Date() } }),
    ).rejects.toThrow();
    await sleep(1600);
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('SUCCEEDED');
    expect(ns.b!.status).toBe('CANCELLED');
    expect(posts()).toHaveLength(1);
    expect(await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'WORKFLOW_TIMEOUT',
    });
  });

  it('CR B-03：节点 READY 后总期限到达，派发不再发出调用（无需等编排器先中止）', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain(), { maxMs: 1000 });
    stub.set((req) => syncOk(req, '文案'));
    await advanceWorkflow(deps, ids.runId);
    expect((await nodesOf(ids.runId)).a!.status).toBe('READY');
    await sleep(1100);
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('skipped');
    expect(posts()).toHaveLength(0);
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('CANCELLED');
    expect(ns.b!.status).not.toBe('SUCCEEDED');
    expect(await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'WORKFLOW_TIMEOUT',
    });
    const hold = await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } });
    expect(hold.status).toBe('RELEASED');
  });

  it('CR B-01：必需节点失败事务提交、编排器尚未推进时，并行节点的派发不再发出调用', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) => (nodeOf(req) === 'p' ? { status: 401, json: {} } : syncOk(req, 'q 结果')));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('failed');
    // 失败中标记与节点失败同事务写入
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).errorCode).toBe(
      'AGENT_AUTH_FAILED',
    );
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('skipped');
    expect(posts().map(nodeOf)).toEqual(['p']);
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.q!.status).toBe('CANCELLED');
    expect(ns.j!.status).toBe('SKIPPED');
    expect(await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'AGENT_AUTH_FAILED',
    });
  });

  it('CR B-01：失败中标记写入后 Worker 中断，进行中的调用不再重放，转为结果不明、冻结保持', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    let qCalls = 0;
    stub.set((req) => {
      if (nodeOf(req) === 'p') return { status: 401, json: {} };
      qCalls += 1;
      return { ...syncOk(req, 'q 结果'), delayMs: 2500 };
    });
    await advanceWorkflow(deps, ids.runId);
    // q 发出后长时间未返回（Worker 视角：执行中中断）
    const hanging = dispatchNode(deps, ids.nodes.q!);
    await waitInv(ids.nodes.q!, 'SENT');
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('failed');
    await expireLease(ids.nodes.q!);
    await recoverOnce(deps);
    await hanging;
    expect(qCalls).toBe(1);
    const run = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(run.status).toBe('UNKNOWN_OUTCOME');
    const hold = await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } });
    expect(hold.status).toBe('HELD');
  });

  it('CR I-03：必需节点失败时，已返回结果、产物入库中的并行节点不被取消，入库完成后再收尾', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) =>
      nodeOf(req) === 'p'
        ? { status: 401, json: {} }
        : {
            status: 200,
            json: {
              protocolVersion: 'marketplace-http-v1',
              invocationId: req.body!.invocationId,
              status: 'SUCCEEDED',
              output: {
                text: 'q 结果',
                artifacts: [
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    url: `${fileBase}/cat.png`,
                    name: 'cat.png',
                  },
                ],
              },
            },
          },
    );
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('processing');
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('failed');
    await advanceWorkflow(deps, ids.runId);
    let ns = await nodesOf(ids.runId);
    expect(ns.q!.status).toBe('RUNNING');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('RUNNING');
    await drive();
    ns = await nodesOf(ids.runId);
    expect(ns.q!.status).toBe('SUCCEEDED');
    expect(
      (await db.artifact.findFirstOrThrow({ where: { nodeRunId: ids.nodes.q! } })).scanStatus,
    ).toBe('CLEAN');
    expect(ns.j!.status).toBe('SKIPPED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('FAILED');
  });

  it('R2-B01：派发准备耗时后，持久化的调用期限与声明的超时都不超过工作流总期限', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain(), { maxMs: 4000 });
    stub.set((req) => syncOk(req, '文案'));
    await advanceWorkflow(deps, ids.runId);
    // 发出事件通知（认领 SENT 之后、调用网关之前）耗时 1.5 秒
    const slow: ExecDeps = {
      ...deps,
      notify: async () => {
        await sleep(1500);
      },
    };
    expect(await dispatchNode(slow, ids.nodes.a!)).toBe('succeeded');
    const run = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    const inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodes.a! } });
    expect(inv.deadline.getTime()).toBeLessThanOrEqual(run.deadlineAt!.getTime());
    const sentAt = inv.sentAt!.getTime();
    const declared = (posts()[0]!.body!.limits as { timeoutSeconds: number }).timeoutSeconds;
    // 网关调用时剩余不足 run.deadlineAt - (sentAt + 1.5s)
    expect(declared * 1000).toBeLessThanOrEqual(run.deadlineAt!.getTime() - sentAt - 1500);
  });

  it('R2-B01：认领后到调用网关前总期限已过：不发出请求，节点确定失败、Run 失败并释放冻结', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain(), { maxMs: 1000 });
    stub.set((req) => syncOk(req, '文案'));
    await advanceWorkflow(deps, ids.runId);
    const slow: ExecDeps = {
      ...deps,
      notify: async () => {
        await sleep(1200);
      },
    };
    expect(await dispatchNode(slow, ids.nodes.a!)).toBe('failed');
    expect(posts()).toHaveLength(0);
    expect((await nodesOf(ids.runId)).a).toMatchObject({
      status: 'FAILED',
      errorCode: 'AGENT_TIMEOUT',
    });
    await drive();
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('FAILED');
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'RELEASED',
    );
  });

  it('R2-B02：失败推进与停止推进都丢失时，恢复器补投推进，Run 最终收尾', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) => (nodeOf(req) === 'p' ? { status: 401, json: {} } : syncOk(req, 'q')));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('failed');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('skipped');
    // 已写入的推进全部“已投递但丢失”
    await db.outboxEvent.updateMany({
      data: { status: 'SENT', createdAt: new Date(Date.now() - 300_000) },
    });
    expect((await nodesOf(ids.runId)).q!.status).toBe('READY');
    expect((await recoverOnce(deps)).advanced).toBe(1);
    await drive();
    expect((await nodesOf(ids.runId)).q!.status).toBe('CANCELLED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('FAILED');
  });

  it('R2-I02：其他分支结果不明（Run UNKNOWN_OUTCOME）时，已成功调用的产物继续入库，Run 保持结果不明与冻结', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    // 分支 p 的调用真实地转为结果不明（18 起：Run 收尾按节点状态判断，结果不明的节点保持未终态）
    stub.set((req) =>
      nodeOf(req) === 'p' ? { ...syncOk(req, 'p'), delayMs: 800 } : withImage(req, 'q 结果'),
    );
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.p!);
    await waitInv(ids.nodes.p!, 'SENT');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('processing');
    await uncertainNow(ids.runId, ids.nodes.p!, 'p');
    await hanging;
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    await ingestArtifacts(deps, ids.nodes.q!);
    // 入库后继续驱动（推进、恢复）：Run 不离开结果不明、冻结不释放（R3-S02）
    await drive();
    await recoverOnce(deps);
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.q!.status).toBe('SUCCEEDED');
    expect(
      (await db.artifact.findFirstOrThrow({ where: { nodeRunId: ids.nodes.q! } })).scanStatus,
    ).toBe('CLEAN');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'HELD',
    );
  });

  it('R2-I03：Run 尚未发出任何调用、全部节点终态且无必需节点失败（防御）：Run 失败收尾，不停在排队中', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    // 绕过定义校验（fixture 不校验）：唯一节点可选
    const ids = await acceptTemplate(
      db,
      a,
      def(
        [
          node('start', 'start'),
          agentNode('a', {
            capabilityId: 'text.copywrite',
            required: false,
            inputMapping: { prompt: { literal: 'a|x' } },
          }),
          node('end', 'end'),
        ],
        edges(['start', 'a'], ['a', 'end']),
      ),
    );
    await advanceWorkflow(deps, ids.runId);
    // 受理后服务被暂停：发送前确定失败
    await db.agent.update({ where: { id: a.agentId }, data: { status: 'PAUSED' } });
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('failed');
    await drive();
    expect(posts()).toHaveLength(0);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('FAILED');
  });

  it('R3-S01：此前尝试可能已执行、重试时到调用网关前总期限已过：不发出请求，Run 结果不明、冻结保持', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain(), { maxMs: 2500 });
    stub.set(() => ({ status: 503, json: {} }));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('retry');
    expect(
      await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId: ids.nodes.a! } }),
    ).toMatchObject({ status: 'RETRY_WAIT', mayHaveExecuted: true });
    await due(ids.nodes.a!);
    const slow: ExecDeps = {
      ...deps,
      notify: async () => {
        await sleep(2600);
      },
    };
    await dispatchNode(slow, ids.nodes.a!);
    expect(posts()).toHaveLength(1);
    await drive();
    expect(posts()).toHaveLength(1);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'HELD',
    );
  });

  it('R3-S02：失败中的派发停止推进同一分钟去重、跨分钟重新投递；取消与终态事件各一次、事件序号连续', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) => (nodeOf(req) === 'p' ? { status: 401, json: {} } : syncOk(req, 'q')));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('failed');
    const stops = () =>
      db.outboxEvent.count({
        where: { dedupKey: { startsWith: `wf:${ids.runId}:stop:${ids.nodes.q!}:` } },
      });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect(await dispatchNode(deps, ids.nodes.q!)).toBe('skipped');
      expect(await dispatchNode(deps, ids.nodes.q!)).toBe('skipped');
      expect(await stops()).toBe(1);
      clock.mockReturnValue(now + 60_000);
      expect(await dispatchNode(deps, ids.nodes.q!)).toBe('skipped');
      expect(await stops()).toBe(2);
    } finally {
      clock.mockRestore();
    }
    await drive();
    expect(posts().map(nodeOf)).toEqual(['p']);
    const ev = await eventsOf(ids.runId);
    expect(ev.filter((e) => e.type === 'node.cancelled' && e.nodeId === 'q')).toHaveLength(1);
    expect(ev.filter((e) => e.type.startsWith('run.') && e.type !== 'run.started')).toEqual([
      { type: 'run.failed', nodeId: undefined },
    ]);
    await expectContiguousSeq(ids.runId);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('FAILED');
  });

  it('R3-B01：对象存储持续不可读时，必需节点失败的 Run 仍能收尾（失败收尾不读取转存文本）', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    const big = `q|${'长'.repeat(100_000)}`;
    stub.set((req) => (nodeOf(req) === 'p' ? { status: 401, json: {} } : syncOk(req, big)));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('succeeded');
    expect(
      (await db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodes.q! } })).outputKey,
    ).not.toBeNull();
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('failed');
    expect(await advanceWorkflow(brokenStorage(), ids.runId)).toBe('failed');
    expect(storageReads.count).toBe(0);
    expect((await nodesOf(ids.runId)).j!.status).toBe('SKIPPED');
    // 16 REQ-002：q 已交付 → 部分交付进入待验收，冻结保持到验收结算
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'HELD',
    );
    expect(await db.job.findFirstOrThrow({ where: { currentRunId: ids.runId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: true,
    });
  });

  it('R3-B01：对象存储持续不可读时，总期限已到的 Run 仍以 WORKFLOW_TIMEOUT 收尾', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain(), { maxMs: 1500 });
    stub.set((req) => syncOk(req, `a|${'长'.repeat(100_000)}`));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('succeeded');
    await sleep(1600);
    expect(await advanceWorkflow(brokenStorage(), ids.runId)).toBe('failed');
    expect(storageReads.count).toBe(0);
    expect((await nodesOf(ids.runId)).b!.status).toBe('CANCELLED');
    expect(await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'WORKFLOW_TIMEOUT',
    });
  });

  it('R3-I01：失败中两个并行分支都在可能已执行的等待重试：两个调用都转结果不明并各记事件，Run 结果不明、冻结保持', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel(), { maxMs: 1500 });
    stub.set(() => ({ status: 503, json: {} }));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('retry');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('retry');
    await sleep(1600);
    expect(await advanceWorkflow(deps, ids.runId)).toBe('unknown');
    const ns = await nodesOf(ids.runId);
    expect(ns.p!.invocation!.status).toBe('UNKNOWN');
    expect(ns.q!.invocation!.status).toBe('UNKNOWN');
    const ev = await eventsOf(ids.runId);
    expect(
      ev
        .filter((e) => e.type === 'invocation.uncertain')
        .map((e) => e.nodeId)
        .sort(),
    ).toEqual(['p', 'q']);
    expect(ev.filter((e) => e.type === 'run.unknown_outcome')).toHaveLength(1);
    await expectContiguousSeq(ids.runId);
    await drive();
    expect(posts()).toHaveLength(2);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'HELD',
    );
  });

  it('R3-I02：派发读取节点后、创建调用记录前节点被编排器停止：不创建调用记录、不发出请求', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) => syncOk(req, 'x'));
    await advanceWorkflow(deps, ids.runId);
    let first = true;
    const realDb = deps.db;
    const nodeRunProxy = new Proxy(realDb.nodeRun, {
      get(t, prop) {
        const v = Reflect.get(t, prop) as unknown;
        if (prop === 'findUnique' && first) {
          return async (args: unknown) => {
            first = false;
            const res = await (v as (x: unknown) => Promise<unknown>).call(t, args);
            // 读取之后：另一分支必需失败，编排器写入失败中标记并停止 q
            await realDb.$transaction(async (tx) => {
              const r = await runs.lockRun(tx, ids.runId);
              await tx.run.update({
                where: { id: r!.id },
                data: { errorCode: 'AGENT_AUTH_FAILED', errorMessage: '节点 p 失败' },
              });
              await runs.cancelNode(tx, ids.runId, { id: ids.nodes.q!, nodeKey: 'q' }, 'CANCELLED');
            });
            return res;
          };
        }
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const dbProxy = new Proxy(realDb, {
      get(t, prop) {
        if (prop === 'nodeRun') return nodeRunProxy;
        const v = Reflect.get(t, prop) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    expect(await dispatchNode({ ...deps, db: dbProxy }, ids.nodes.q!)).toBe('skipped');
    expect(first).toBe(false);
    expect(await db.agentInvocation.count({ where: { nodeRunId: ids.nodes.q! } })).toBe(0);
    expect(posts()).toHaveLength(0);
    expect((await nodesOf(ids.runId)).q!.status).toBe('CANCELLED');
  });

  it('R4-B01：同一批就绪节点中必需节点映射失败、另一节点等待重读文本：失败中标记与停止同事务提交，不派发其他节点', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    // start → u → fork → x ∥ y ∥ b → join → end；u 输出大文本（转存），b 需要它，x 映射缺字段
    const wf = def(
      [
        node('start', 'start'),
        agentNode('u', {
          capabilityId: 'text.research',
          inputMapping: { prompt: { literal: 'u|调研' } },
        }),
        node('fork', 'parallel'),
        agentNode('x', {
          capabilityId: 'text.analysis',
          inputMapping: { prompt: 'job.input.missing' },
        }),
        agentNode('y', {
          capabilityId: 'text.copywrite',
          inputMapping: { prompt: { literal: 'y|文案' } },
        }),
        agentNode('b', {
          capabilityId: 'text.review',
          inputMapping: { prompt: 'nodes.u.output.text' },
        }),
        node('join', 'merge'),
        node('end', 'end'),
      ],
      edges(
        ['start', 'u'],
        ['u', 'fork'],
        ['fork', 'x'],
        ['fork', 'y'],
        ['fork', 'b'],
        ['x', 'join'],
        ['y', 'join'],
        ['b', 'join'],
        ['join', 'end'],
      ),
    );
    const ids = await acceptTemplate(db, a, wf, { input: { other: 1 } });
    stub.set((req) => syncOk(req, nodeOf(req) === 'u' ? `u|${'长'.repeat(100_000)}` : 'ok'));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.u!)).toBe('succeeded');
    expect(
      (await db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodes.u! } })).outputKey,
    ).not.toBeNull();
    // 对象存储不可读：b 的文本读不回来，但 x 的失败必须在同一次推进中写入失败中标记并停止 y、b。
    // 两次推进事务之间（外层重读文本时）插入 y 的派发：若上一事务只提交了部分推进（y 就绪、无失败中标记），y 会被发出
    const broken = brokenStorage();
    let loads = 0;
    const runProxy = new Proxy(db.run, {
      get(t, prop) {
        const v = Reflect.get(t, prop) as unknown;
        if (prop === 'findUnique')
          return async (args: unknown) => {
            if (++loads > 1) await dispatchNode(deps, ids.nodes.y!);
            return (v as (x: unknown) => Promise<unknown>).call(t, args);
          };
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const dbProxy = new Proxy(db, {
      get(t, prop) {
        if (prop === 'run') return runProxy;
        const v = Reflect.get(t, prop) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    expect(await advanceWorkflow({ ...broken, db: dbProxy }, ids.runId)).toBe('failed');
    expect(posts().map(nodeOf)).toEqual(['u']);
    const ns = await nodesOf(ids.runId);
    expect(ns.x!.status).toBe('FAILED');
    expect(ns.y!.status).toBe('CANCELLED');
    expect(ns.b!.status).not.toBe('READY');
    expect(ns.y!.invocation).toBeNull();
    expect(await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'MAPPING_UNRESOLVED',
    });
    await drive();
    expect(posts().map(nodeOf)).toEqual(['u']);
    await expectContiguousSeq(ids.runId);
  });

  it('R4-I01：下游只引用上游产物（文本转存且对象存储不可读）：不读取文本，节点照常就绪', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    // p 小文本、q 大文本 + 产物；j 需要 p 的文本与 q 的产物，不需要 q 的文本
    const wf = def(
      [
        node('start', 'start'),
        node('fork', 'parallel'),
        agentNode('p', {
          capabilityId: 'text.research',
          inputMapping: { prompt: { literal: 'p|调研' } },
        }),
        agentNode('q', {
          capabilityId: 'image.generate',
          inputMapping: { prompt: { literal: 'q|图片' } },
        }),
        node('join', 'merge'),
        agentNode('j', {
          capabilityId: 'text.copywrite',
          attachments: true,
          inputMapping: { prompt: 'nodes.p.output.text', images: 'nodes.q.artifacts' },
        }),
        node('end', 'end'),
      ],
      edges(
        ['start', 'fork'],
        ['fork', 'p'],
        ['fork', 'q'],
        ['p', 'join'],
        ['q', 'join'],
        ['join', 'j'],
        ['j', 'end'],
      ),
    );
    const ids = await acceptTemplate(db, a, wf);
    stub.set((req) =>
      nodeOf(req) === 'q' ? withImage(req, `q|${'长'.repeat(100_000)}`) : syncOk(req, 'p 结果'),
    );
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('succeeded');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('processing');
    await ingestArtifacts(deps, ids.nodes.q!);
    const q = await db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodes.q! } });
    expect(q.status).toBe('SUCCEEDED');
    expect(q.outputKey).not.toBeNull();
    expect(await advanceWorkflow(brokenStorage(), ids.runId)).toBe('advanced');
    expect(storageReads.count).toBe(0);
    const j = await db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodes.j! } });
    expect(j.status).toBe('READY');
    expect((j.input as { prompt: string }).prompt).toBe('p 结果');
    expect(j.inputArtifacts).toEqual([
      {
        key: 'images',
        artifactIds: [
          (await db.artifact.findFirstOrThrow({ where: { nodeRunId: ids.nodes.q! } })).id,
        ],
      },
    ]);
  });

  it('R5-I01：一个分支等待重试（可能已执行）时另一分支直接结果不明：等待重试的调用同时转 UNKNOWN 并记事件，下游停止，不再重试', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) =>
      nodeOf(req) === 'p' ? { status: 503, json: {} } : { ...syncOk(req, 'q'), delayMs: 800 },
    );
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('retry');
    const hanging = dispatchNode(deps, ids.nodes.q!);
    await waitInv(ids.nodes.q!, 'SENT');
    await uncertainNow(ids.runId, ids.nodes.q!, 'q');
    let ns = await nodesOf(ids.runId);
    expect(ns.p!.invocation!.status).toBe('UNKNOWN');
    expect(ns.p!.invocation!.nextRetryAt).toBeNull();
    expect(ns.j!.status).toBe('CANCELLED');
    const ev = await eventsOf(ids.runId);
    expect(
      ev
        .filter((e) => e.type === 'invocation.uncertain')
        .map((e) => e.nodeId)
        .sort(),
    ).toEqual(['p', 'q']);
    expect(ev.filter((e) => e.type === 'run.unknown_outcome')).toHaveLength(1);
    await hanging;
    // 重复投递 p 的重试：不再发送（R6-S02：不改写 UNKNOWN 调用的重试时间）
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('skipped');
    await drive();
    await recoverOnce(deps);
    await drive();
    expect(posts().map(nodeOf).sort()).toEqual(['p', 'q']);
    ns = await nodesOf(ids.runId);
    expect(ns.p!.invocation!.status).toBe('UNKNOWN');
    expect(ns.p!.invocation!.nextRetryAt).toBeNull();
    // 迟到响应、重复派发与恢复之后事件仍各一次，且调用的结果不明事件早于 Run 的（R6-S01）
    const after = await eventsOf(ids.runId);
    const uncertainIdx = after.flatMap((e, i) => (e.type === 'invocation.uncertain' ? [i] : []));
    expect(uncertainIdx.map((i) => after[i]!.nodeId).sort()).toEqual(['p', 'q']);
    const runUnknown = after.flatMap((e, i) => (e.type === 'run.unknown_outcome' ? [i] : []));
    expect(runUnknown).toHaveLength(1);
    expect(Math.max(...uncertainIdx)).toBeLessThan(runUnknown[0]!);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'HELD',
    );
    await expectContiguousSeq(ids.runId);
  });

  it('R5-I01：必需节点失败后、编排器推进前另一分支先结果不明：失败节点的下游标 SKIPPED，不停在等待中', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) =>
      nodeOf(req) === 'p' ? { status: 401, json: {} } : { ...syncOk(req, 'q'), delayMs: 800 },
    );
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.q!);
    await waitInv(ids.nodes.q!, 'SENT');
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('failed');
    await uncertainNow(ids.runId, ids.nodes.q!, 'q');
    await hanging;
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.p!.status).toBe('FAILED');
    expect(ns.j!.status).toBe('SKIPPED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'HELD',
    );
    await expectContiguousSeq(ids.runId);
  });

  it('R5-I02：等待重读文本的节点排在映射失败节点之前：Run 失败原因仍是真正失败的节点', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    // 与 R4-B01 相反的节点顺序：b（需要 u 的转存文本）在 x（映射缺字段）之前
    const wf = def(
      [
        node('start', 'start'),
        agentNode('u', {
          capabilityId: 'text.research',
          inputMapping: { prompt: { literal: 'u|调研' } },
        }),
        node('fork', 'parallel'),
        agentNode('b', {
          capabilityId: 'text.review',
          inputMapping: { prompt: 'nodes.u.output.text' },
        }),
        agentNode('x', {
          capabilityId: 'text.analysis',
          inputMapping: { prompt: 'job.input.missing' },
        }),
        node('join', 'merge'),
        node('end', 'end'),
      ],
      edges(
        ['start', 'u'],
        ['u', 'fork'],
        ['fork', 'b'],
        ['fork', 'x'],
        ['b', 'join'],
        ['x', 'join'],
        ['join', 'end'],
      ),
    );
    const ids = await acceptTemplate(db, a, wf, { input: { other: 1 } });
    stub.set((req) => syncOk(req, `u|${'长'.repeat(100_000)}`));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.u!)).toBe('succeeded');
    expect(await advanceWorkflow(brokenStorage(), ids.runId)).toBe('failed');
    const ns = await nodesOf(ids.runId);
    expect(ns.x!.status).toBe('FAILED');
    expect(ns.b!.status).toBe('CANCELLED');
    const run = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(run.errorCode).toBe('MAPPING_UNRESOLVED');
    expect(run.errorMessage).toContain('节点 x 失败');
    const failed = await db.runEvent.findFirstOrThrow({
      where: { runId: ids.runId, type: 'run.failed' },
    });
    expect(failed.payload).toMatchObject({ errorCode: 'MAPPING_UNRESOLVED' });
  });

  it('R5-I03 / R5-I04：可选上游失败且映射未声明默认值 → MAPPING_UNRESOLVED；必需失败经过可选节点后的下游为 SKIPPED', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    // a（可选）→ b（必需，映射 a 的文本且无默认值）
    const ids = await acceptTemplate(db, a, chain({ prompt: 'nodes.a.output.text' }, false));
    stub.set(() => ({ status: 401, json: {} }));
    await drive();
    let ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('FAILED');
    expect(ns.b).toMatchObject({ status: 'FAILED', errorCode: 'MAPPING_UNRESOLVED' });
    expect(posts().map(nodeOf)).toEqual(['a']);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).errorCode).toBe(
      'MAPPING_UNRESOLVED',
    );

    // a（必需）→ b（可选）→ c（必需）：a 失败，b、c 都是 SKIPPED
    await resetDatabase(db);
    stub.requests.length = 0;
    const a2 = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids2 = await acceptTemplate(
      db,
      a2,
      def(
        [
          node('start', 'start'),
          agentNode('a', {
            capabilityId: 'text.copywrite',
            inputMapping: { prompt: { literal: 'a|x' } },
          }),
          agentNode('b', {
            capabilityId: 'text.review',
            required: false,
            inputMapping: { prompt: { literal: 'b|x' } },
          }),
          agentNode('c', {
            capabilityId: 'image.generate',
            inputMapping: { prompt: { literal: 'c|x' } },
          }),
          node('end', 'end'),
        ],
        edges(['start', 'a'], ['a', 'b'], ['b', 'c'], ['c', 'end']),
      ),
    );
    await drive();
    ns = await nodesOf(ids2.runId);
    expect(ns.a!.status).toBe('FAILED');
    expect(ns.b!.status).toBe('SKIPPED');
    expect(ns.c!.status).toBe('SKIPPED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids2.runId } })).status).toBe('FAILED');
  });

  it('CR I-05：取消期间节点确定失败，写入 node.failed 事件后按取消收尾', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain());
    stub.set(() => ({ status: 401, json: {}, delayMs: 800 }));
    await advanceWorkflow(deps, ids.runId);
    const pending = dispatchNode(deps, ids.nodes.a!);
    await waitInv(ids.nodes.a!, 'SENT');
    await db.$transaction(async (tx) => {
      const r = await runs.lockRun(tx, ids.runId);
      await runs.transition(tx, 'run', r!.id, 'CANCEL_REQUESTED', {
        cancelRequestedAt: new Date(),
      });
    });
    await pending;
    const ev = await eventsOf(ids.runId);
    expect(ev.filter((e) => e.type === 'node.failed' && e.nodeId === 'a')).toHaveLength(1);
    expect((await nodesOf(ids.runId)).a!.status).toBe('FAILED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('CANCELLED');
  });
});

describe('15 REQ-004.04 检查点与恢复', () => {
  it('节点 2 执行期间 Worker 重启（推进重复投递、恢复器补投）：节点 1 不会被再次调用', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain());
    stub.set((req) => syncOk(req, nodeOf(req) === 'a' ? 'b|文案' : '图'));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('succeeded');
    // 节点 2 READY 后，Worker 中断：派发未执行；推进被重复投递多次
    expect(await advanceWorkflow(deps, ids.runId)).toBe('advanced');
    expect(await advanceWorkflow(deps, ids.runId)).toBe('waiting');
    expect(await advanceWorkflow(deps, ids.runId)).toBe('waiting');
    // 恢复器：节点 2 长时间无进展 → 补投派发
    await db.$executeRaw`UPDATE node_runs SET updated_at = now() - interval '5 minutes' WHERE id = ${ids.nodes.b!}::uuid`;
    await db.outboxEvent.updateMany({
      data: { status: 'SENT', createdAt: new Date(Date.now() - 300_000) },
    });
    const rep = await recoverOnce(deps);
    expect(rep.redispatched).toBe(1);
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('SUCCEEDED');
    expect(ns.b!.status).toBe('SUCCEEDED');
    expect(posts().map(nodeOf)).toEqual(['a', 'b']);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('SUCCEEDED');
  });

  it('推进任务丢失：恢复器补投 workflow-control，Run 继续完成；有近期推进时不补投', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain());
    stub.set((req) => syncOk(req, 'b|文案'));
    // 启动推进还在 PENDING：不补投
    expect((await recoverOnce(deps)).advanced).toBe(0);
    // 启动推进丢失（已标记投递但队列中没有）且 Run 长时间无变化
    await db.outboxEvent.updateMany({
      data: { status: 'SENT', createdAt: new Date(Date.now() - 300_000) },
    });
    await db.$executeRaw`UPDATE runs SET updated_at = now() - interval '5 minutes' WHERE id = ${ids.runId}::uuid`;
    expect((await recoverOnce(deps)).advanced).toBe(1);
    expect((await recoverOnce(deps)).advanced).toBe(0);
    await drive();
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('SUCCEEDED');
  });

  it('CR S-01：节点 2 已发出调用时 Worker 中断：按同一幂等键重放节点 2，节点 1 不再调用；模板 Run 保持 RUNNING', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain());
    let bCalls = 0;
    stub.set((req) => {
      if (nodeOf(req) === 'a') return syncOk(req, 'b|文案');
      bCalls += 1;
      return bCalls === 1 ? { ...syncOk(req, '图'), delayMs: 2000 } : syncOk(req, '图');
    });
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('succeeded');
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.b!);
    const sent = await waitInv(ids.nodes.b!, 'SENT');
    await expireLease(ids.nodes.b!);
    const rep = await recoverOnce(deps);
    expect(rep.replayed).toBe(1);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('RUNNING');
    await drive();
    await hanging;
    const bPosts = posts().filter((r) => nodeOf(r) === 'b');
    expect(posts().filter((r) => nodeOf(r) === 'a')).toHaveLength(1);
    expect(bPosts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(bPosts.map((r) => r.body!.invocationId))).toEqual(new Set([sent.id]));
    // 重放与首次请求：同一幂等请求头与相同的业务输入（R2-S01；limits.timeoutSeconds 随剩余期限变化，不属于业务输入）
    expect(new Set(bPosts.map((r) => r.headers['idempotency-key']))).toEqual(
      new Set([sent.idempotencyKey]),
    );
    expect(new Set(bPosts.map((r) => JSON.stringify(r.body!.input))).size).toBe(1);
    expect((await nodesOf(ids.runId)).b!.status).toBe('SUCCEEDED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('SUCCEEDED');
  });

  it('CR S-01（AT-21）：模板发布新版本（改变映射）后，已开始的 Run 实际请求仍按旧版本映射', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const v1 = chain({ prompt: 'nodes.a.output.text' });
    const ids = await acceptTemplate(db, a, v1);
    const wv = await db.workflowVersion.findUniqueOrThrow({ where: { id: ids.versionId } });
    await db.workflowVersion.create({
      data: {
        workflowId: wv.workflowId,
        version: 2,
        definition: chain({ prompt: { literal: 'b|新版本' } }) as unknown as Prisma.InputJsonValue,
      },
    });
    stub.set((req) => syncOk(req, nodeOf(req) === 'a' ? 'b|旧版本文案' : '图'));
    await drive();
    expect(posts().at(-1)!.body!.input).toEqual({ prompt: 'b|旧版本文案' });
  });

  it('CR B-02：上游大文本（转存对象存储）在读取快照之后才成功，不会被误判为映射缺失', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    const big = `q|${'长'.repeat(100_000)}`; // > 256 KB（UTF-8 每字 3 字节）
    const bigP = `p|${'短'.repeat(100_000)}`; // 两个文本来源都转存（R4：多来源缺失后重读）
    stub.set((req) => syncOk(req, nodeOf(req) === 'q' ? big : nodeOf(req) === 'p' ? bigP : '文案'));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('succeeded');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('succeeded');
    const q = await db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodes.q! } });
    expect(q.outputText).toBeNull();
    expect(q.outputKey).not.toBeNull();
    // 模拟时序：事务外读取转存文本时 q 尚未成功（第一次读取看不到它）
    let first = true;
    const realDb = deps.db;
    const nodeRunProxy = new Proxy(realDb.nodeRun, {
      get(t, prop) {
        if (prop === 'findMany' && first) {
          first = false;
          return async () => [];
        }
        const v = Reflect.get(t, prop) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const dbProxy = new Proxy(realDb, {
      get(t, prop) {
        if (prop === 'nodeRun') return nodeRunProxy;
        const v = Reflect.get(t, prop) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    expect(await advanceWorkflow({ ...deps, db: dbProxy }, ids.runId)).toBe('advanced');
    expect(first).toBe(false);
    const j = await db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodes.j! } });
    expect(j.status).toBe('READY');
    expect((j.input as { a: string; b: string }).a).toBe(bigP);
    expect((j.input as { b: string }).b).toBe(big);
  });
});

describe('15 REQ-004.02 产物引用', () => {
  it('上游产物以短期签名地址传给下游（单独的产物引用，不与用户数据混淆），只含已入库的产物；下游输入格式要求产物字段时校验通过（CR I-01）', async () => {
    const a = await publishAgent(db, stub.base, {
      capabilities: CAPS,
      inputSchemas: {
        'image.generate': {
          type: 'object',
          required: ['prompt', 'images'],
          properties: {
            prompt: { type: 'string' },
            images: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['url', 'mimeType'],
                properties: {
                  // 合法的地址约束：编排器预校验必须用与实际相同结构的签名地址（R2-I01）
                  url: {
                    type: 'string',
                    format: 'uri',
                    minLength: 80,
                    pattern: '/artifacts/[0-9a-f-]{36}/agent-content\\?exp=\\d+&sig=',
                  },
                  mimeType: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });
    const ids = await acceptTemplate(
      db,
      a,
      chain({ prompt: { literal: 'b|检查' }, images: 'nodes.a.artifacts' }),
    );
    stub.set((req) =>
      nodeOf(req) === 'a'
        ? {
            status: 200,
            json: {
              protocolVersion: 'marketplace-http-v1',
              invocationId: req.body!.invocationId,
              status: 'SUCCEEDED',
              output: {
                text: '已生成',
                artifacts: [
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    url: `${fileBase}/cat.png`,
                    name: 'cat.png',
                  },
                ],
              },
            },
          }
        : syncOk(req, '通过'),
    );
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('SUCCEEDED');
    expect(ns.b!.status).toBe('SUCCEEDED');
    const art = await db.artifact.findFirstOrThrow({ where: { nodeRunId: ns.a!.id } });
    expect(art.scanStatus).toBe('CLEAN');
    expect(ns.b!.inputArtifacts).toEqual([{ key: 'images', artifactIds: [art.id] }]);
    // 冻结的输入不含产物（发送时才签名）
    expect(ns.b!.input).toEqual({ prompt: 'b|检查' });
    const sent = posts().at(-1)!.body!.input as {
      prompt: string;
      images: { url: string; name: string }[];
    };
    expect(sent.prompt).toBe('b|检查');
    expect(sent.images).toHaveLength(1);
    const u = new URL(sent.images[0]!.url);
    expect(u.pathname).toBe(`/api/v1/artifacts/${art.id}/agent-content`);
    expect(
      verifyAttachmentSignature(
        artifactUrlKey(MASTER),
        art.id,
        u.searchParams.get('exp'),
        u.searchParams.get('sig'),
        JOB_LIMITS.attachmentUrlTtlMs,
      ),
    ).toBe(true);
  });
});

describe('18 DES-003 模板任务的未知结果核对', () => {
  const reconcile = async (
    nodeRunId: string,
    resolution: 'succeeded' | 'failed',
    externalTaskId?: string,
  ) => {
    const inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId } });
    const actor = await db.user.create({
      data: {
        email: `adm-${Date.now()}-${Math.random()}@example.com`,
        passwordHash: 'x',
        nickname: 'a',
      },
    });
    return db.$transaction((tx) =>
      reconciliations.requestReconcile(tx, {
        invocationId: inv.id,
        resolution,
        evidence: '服务方书面确认',
        reason: '人工核对',
        externalTaskId: externalTaskId ?? null,
        actorId: actor.id,
      }),
    );
  };
  /** p ∥ q：q 成功，p 结果不明（j 停止派发） */
  async function parallelUnknown() {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) =>
      nodeOf(req) === 'p' ? { ...syncOk(req, 'p'), delayMs: 800 } : syncOk(req, 'q 结果'),
    );
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.p!);
    await waitInv(ids.nodes.p!, 'SENT');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('succeeded');
    await uncertainNow(ids.runId, ids.nodes.p!, 'p');
    await hanging;
    await drive();
    const ns = await nodesOf(ids.runId);
    expect([ns.p!.status, ns.q!.status, ns.j!.status]).toEqual([
      'RUNNING',
      'SUCCEEDED',
      'CANCELLED',
    ]);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    return ids;
  }

  it('判定失败：节点失败，Run 失败、已交付节点进入部分交付待验收，冻结保留', async () => {
    const ids = await parallelUnknown();
    await reconcile(ids.nodes.p!, 'failed');
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.p).toMatchObject({ status: 'FAILED', errorCode: 'RECONCILED_FAILED' });
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('FAILED');
    expect(await db.job.findUniqueOrThrow({ where: { id: ids.jobId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: true,
    });
    expect((await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).status).toBe(
      'HELD',
    );
    await expectContiguousSeq(ids.runId);
  });

  it('服务不支持状态查询（同步服务）：判定成功的核对被拒绝，调用保持结果不明', async () => {
    const ids = await parallelUnknown();
    const r = await reconcile(ids.nodes.p!, 'succeeded', 'task_p');
    expect(await applyReconcile(deps, r.reconciliation.id)).toBe('rejected');
    const rec = await db.invocationReconciliation.findUniqueOrThrow({
      where: { id: r.reconciliation.id },
    });
    expect(rec.status).toBe('REJECTED');
    expect(rec.rejectReason).toMatch(/未能查到成功结果/);
    expect((await nodesOf(ids.runId)).p!.invocation!.status).toBe('UNKNOWN');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
  });

  it('最后一个节点结果不明、核对查到成功：必需节点全部成功 → Run 成功、任务待验收（非部分交付）', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain());
    stub.set((req) =>
      nodeOf(req) === 'a' ? syncOk(req, 'a 文案') : { ...syncOk(req, 'b'), delayMs: 800 },
    );
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.a!)).toBe('succeeded');
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.b!);
    await waitInv(ids.nodes.b!, 'SENT');
    await uncertainNow(ids.runId, ids.nodes.b!, 'b');
    await hanging;
    const r = await reconcile(ids.nodes.b!, 'succeeded', 'task_b');
    // 服务方状态查询（注入网关）返回成功
    const queried: string[] = [];
    const withStatus: ExecDeps = {
      ...deps,
      gateway: {
        ...deps.gateway,
        queryStatus: async (p: { externalTaskId: string }) => {
          queried.push(p.externalTaskId);
          return { kind: 'succeeded', output: { text: 'b 结果', artifacts: [] }, simulated: null };
        },
      } as unknown as ExecDeps['gateway'],
    };
    expect(await applyReconcile(withStatus, r.reconciliation.id)).toBe('applied');
    expect(queried).toEqual(['task_b']);
    await drive();
    const ns = await nodesOf(ids.runId);
    expect([ns.a!.status, ns.b!.status]).toEqual(['SUCCEEDED', 'SUCCEEDED']);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('SUCCEEDED');
    expect(await db.job.findUniqueOrThrow({ where: { id: ids.jobId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: false,
    });
    await expectContiguousSeq(ids.runId);
  });

  /** 注入网关：状态查询返回成功（同步测试服务不支持查询） */
  const succeededGateway = (text: string): ExecDeps => ({
    ...deps,
    gateway: {
      ...deps.gateway,
      queryStatus: async () => ({
        kind: 'succeeded',
        output: { text, artifacts: [] },
        simulated: null,
      }),
    } as unknown as ExecDeps['gateway'],
  });
  const requestCancel = (runId: string) =>
    db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, runId))!;
      expect(
        await runs.transition(tx, 'run', run.id, 'CANCEL_REQUESTED', {
          cancelRequestedAt: new Date(),
        }),
      ).toBe(true);
    });

  it('CR S-02：取消中节点结果不明、核对查到成功（已有交付节点）：该节点不计入交付，只按已交付节点结算与发放奖励', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) =>
      nodeOf(req) === 'p' ? { ...syncOk(req, 'p'), delayMs: 800 } : syncOk(req, 'q 结果'),
    );
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.p!);
    await waitInv(ids.nodes.p!, 'SENT');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('succeeded');
    await requestCancel(ids.runId);
    await uncertainNow(ids.runId, ids.nodes.p!, 'p');
    await hanging;
    const run = await db.run.findUniqueOrThrow({ where: { id: ids.runId } });
    expect(run).toMatchObject({ status: 'UNKNOWN_OUTCOME', errorCode: 'AGENT_NETWORK_ERROR' });

    const r = await reconcile(ids.nodes.p!, 'succeeded', 'task_p');
    expect(await applyReconcile(succeededGateway('p 迟到结果'), r.reconciliation.id)).toBe(
      'applied',
    );
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.p).toMatchObject({ status: 'CANCELLED', errorCode: 'RESULT_AFTER_CANCEL' });
    expect(ns.q!.status).toBe('SUCCEEDED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('CANCELLED');
    expect(await db.job.findUniqueOrThrow({ where: { id: ids.jobId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: true,
    });

    // 验收结算：只有 q 计入（结算明细与奖励）
    const quoteId = (await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).quoteId!;
    // 测试库没有种子数据：补上报价引用的平台费规则（部分交付按规则重算平台费）
    const { feeRuleVersion } = await db.quote.findUniqueOrThrow({ where: { id: quoteId } });
    await db.platformFeeRule.upsert({
      where: { version: feeRuleVersion },
      create: { version: feeRuleVersion, rateBps: 1000, minCredits: 0 },
      update: {},
    });
    const s = await acceptance.settlementOf(db, { id: ids.runId, quoteId });
    expect(s.delivered.map((i) => i.nodeKey)).toEqual(['q']);
    const qItem = s.items.find((i) => i.nodeKey === 'q')!;
    const pItem = s.items.find((i) => i.nodeKey === 'p')!;
    const settled = await db.$transaction(async (tx) => {
      const job = (await acceptance.lockJob(tx, ids.jobId))!;
      return acceptance.settleReview(tx, job, { caseStatus: 'ACCEPTED' });
    });
    expect(settled.settledCredits).toBe(s.total);
    const rewarded = await db.developerRewardLedger.findMany({ select: { quoteItemId: true } });
    expect(rewarded.map((x) => x.quoteItemId)).toEqual([qItem.quoteItemId]);
    expect(rewarded.map((x) => x.quoteItemId)).not.toContain(pItem.quoteItemId);
    await expectContiguousSeq(ids.runId);
  });

  it('CR S-02：取消中节点结果不明、核对查到成功（没有其他交付节点）：任务取消、冻结全部释放，不进入部分交付', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, chain());
    stub.set((req) => ({ ...syncOk(req, 'a'), delayMs: 800 }));
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.a!);
    await waitInv(ids.nodes.a!, 'SENT');
    await requestCancel(ids.runId);
    await uncertainNow(ids.runId, ids.nodes.a!, 'a');
    await hanging;
    const r = await reconcile(ids.nodes.a!, 'succeeded', 'task_a');
    expect(await applyReconcile(succeededGateway('a 迟到结果'), r.reconciliation.id)).toBe(
      'applied',
    );
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.a!.status).toBe('CANCELLED');
    expect(ns.b!.status).not.toBe('SUCCEEDED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('CANCELLED');
    expect(await db.job.findUniqueOrThrow({ where: { id: ids.jobId } })).toMatchObject({
      status: 'CANCELLED',
      partialDelivery: false,
    });
    expect(await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).toMatchObject({
      status: 'RELEASED',
      consumed: 0,
    });
    await expectContiguousSeq(ids.runId);
  });

  /** 测试库没有种子数据：补上报价引用的平台费规则（部分交付按规则重算平台费） */
  async function feeRuleFor(runId: string) {
    const quoteId = (await db.run.findUniqueOrThrow({ where: { id: runId } })).quoteId!;
    const { feeRuleVersion } = await db.quote.findUniqueOrThrow({ where: { id: quoteId } });
    await db.platformFeeRule.upsert({
      where: { version: feeRuleVersion },
      create: { version: feeRuleVersion, rateBps: 1000, minCredits: 0 },
      update: {},
    });
    return quoteId;
  }

  it('R2-S01：工作流超时停止（非用户取消）转结果不明：核对 p 成功、q 失败 → 按失败收尾，p 进入部分交付并结算、发放奖励', async () => {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel(), { maxMs: 1500 });
    stub.set(() => ({ status: 503, json: {} }));
    await advanceWorkflow(deps, ids.runId);
    expect(await dispatchNode(deps, ids.nodes.p!)).toBe('retry');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('retry');
    await sleep(1600);
    expect(await advanceWorkflow(deps, ids.runId)).toBe('unknown');
    expect(await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).toMatchObject({
      status: 'UNKNOWN_OUTCOME',
      errorCode: 'WORKFLOW_OUTCOME_UNKNOWN',
      cancelRequestedAt: null,
    });

    const rp = await reconcile(ids.nodes.p!, 'succeeded', 'task_p');
    expect(await applyReconcile(succeededGateway('p 结果'), rp.reconciliation.id)).toBe('applied');
    await reconcile(ids.nodes.q!, 'failed');
    await drive();
    const ns = await nodesOf(ids.runId);
    expect([ns.p!.status, ns.q!.status]).toEqual(['SUCCEEDED', 'FAILED']);
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('FAILED');
    expect(await db.job.findUniqueOrThrow({ where: { id: ids.jobId } })).toMatchObject({
      status: 'REVIEWING',
      partialDelivery: true,
    });
    const quoteId = await feeRuleFor(ids.runId);
    const st = await acceptance.settlementOf(db, { id: ids.runId, quoteId });
    expect(st.delivered.map((i) => i.nodeKey)).toEqual(['p']);
    const settled = await db.$transaction(async (tx) =>
      acceptance.settleReview(tx, (await acceptance.lockJob(tx, ids.jobId))!, {
        caseStatus: 'ACCEPTED',
      }),
    );
    expect(settled.settledCredits).toBe(st.total);
    expect(settled.settledCredits).toBeGreaterThan(0);
    expect(
      (await db.developerRewardLedger.findMany({ select: { quoteItemId: true } })).map(
        (x) => x.quoteItemId,
      ),
    ).toEqual([st.delivered[0]!.quoteItemId]);
    await expectContiguousSeq(ids.runId);
  });

  /**
   * R2-S03：取消时 q 产物入库中、p 调用仍在途。入库分支立即按取消关闭（不等 p），
   * p 随后结果不明，核对（成功或失败）后 Run 按取消收尾、冻结全部释放。
   * legacy=true：模拟修复前留下的状态（产物已作废、节点仍开放），由恢复器补投入库收口。
   */
  async function cancelWhileIngesting(resolution: 'succeeded' | 'failed', legacy = false) {
    const a = await publishAgent(db, stub.base, { capabilities: CAPS });
    const ids = await acceptTemplate(db, a, parallel());
    stub.set((req) =>
      nodeOf(req) === 'q' ? withImage(req, 'q 结果') : { ...syncOk(req, 'p'), delayMs: 800 },
    );
    await advanceWorkflow(deps, ids.runId);
    const hanging = dispatchNode(deps, ids.nodes.p!);
    await waitInv(ids.nodes.p!, 'SENT');
    expect(await dispatchNode(deps, ids.nodes.q!)).toBe('processing');
    await requestCancel(ids.runId);
    if (legacy) {
      await db.artifact.updateMany({
        where: { nodeRunId: ids.nodes.q! },
        data: { scanStatus: 'REJECTED', rejectCode: 'NODE_CLOSED', leaseUntil: null },
      });
    } else {
      expect(await ingestArtifacts(deps, ids.nodes.q!)).toBe('cancelled');
      const q = (await nodesOf(ids.runId)).q!;
      expect(q).toMatchObject({ status: 'CANCELLED', errorCode: 'RESULT_AFTER_CANCEL' });
      // p 仍在途：Run 暂不能收尾
      expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
        'CANCEL_REQUESTED',
      );
    }
    await uncertainNow(ids.runId, ids.nodes.p!, 'p');
    await hanging;
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe(
      'UNKNOWN_OUTCOME',
    );
    if (resolution === 'succeeded') {
      const r = await reconcile(ids.nodes.p!, 'succeeded', 'task_p');
      expect(await applyReconcile(succeededGateway('p 迟到'), r.reconciliation.id)).toBe('applied');
    } else await reconcile(ids.nodes.p!, 'failed');
    if (legacy) {
      // 修复前的状态：q 仍开放，Run 停在结果不明；恢复器补投入库后收口
      expect((await nodesOf(ids.runId)).q!.status).toBe('RUNNING');
      await db.$executeRaw`UPDATE node_runs SET updated_at = now() - interval '1 hour' WHERE id = ${ids.nodes.q!}::uuid`;
      // 原入库任务早已投递（遗留状态发生在很久以前）
      await db.$executeRaw`UPDATE outbox_events SET status = 'SENT', created_at = now() - interval '1 hour' WHERE dedup_key LIKE ${`artifact:${ids.nodes.q!}%`}`;
      expect((await recoverOnce(deps)).reingested).toBe(1);
    }
    await drive();
    const ns = await nodesOf(ids.runId);
    expect(ns.q!.status).toBe('CANCELLED');
    expect(ns.p!.status).toBe(resolution === 'succeeded' ? 'CANCELLED' : 'FAILED');
    expect((await db.run.findUniqueOrThrow({ where: { id: ids.runId } })).status).toBe('CANCELLED');
    expect(await db.job.findUniqueOrThrow({ where: { id: ids.jobId } })).toMatchObject({
      status: 'CANCELLED',
      partialDelivery: false,
    });
    expect(await db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } })).toMatchObject({
      status: 'RELEASED',
      consumed: 0,
    });
    expect(await db.creditLedger.count({ where: { holdId: ids.holdId, type: 'RELEASE' } })).toBe(1);
    await expectContiguousSeq(ids.runId);
  }

  it('R2-S03：取消时一个分支产物入库中、另一分支在途后结果不明 → 核对成功：Run 取消、冻结全部释放', async () => {
    await cancelWhileIngesting('succeeded');
  });

  it('R2-S03：同上 → 核对失败：Run 取消、冻结全部释放', async () => {
    await cancelWhileIngesting('failed');
  });

  it('R2-S03：修复前遗留的“产物已作废、节点仍开放”：恢复器补投入库收口，Run 取消、冻结释放', async () => {
    await cancelWhileIngesting('failed', true);
  });
});
