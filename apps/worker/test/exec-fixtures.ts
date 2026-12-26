import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { AgentGateway, SafeHttpClient } from '@agent-studio/agent-gateway';
import { artifactUrlKey, attachmentUrlKey, LocalStorageDriver } from '@agent-studio/agent-runtime';
import {
  credentials,
  credits,
  type Prisma,
  type PrismaClient,
  registry,
  runs,
} from '@agent-studio/database';
import type { WorkflowDefinition } from '@agent-studio/contracts';
import { compileWorkflow, workflowDeadlineMs } from '@agent-studio/workflow-engine';
import type { ExecDeps } from '../src/execution/deps';

export const MASTER = randomBytes(32).toString('base64');
export const TOKEN = 'stub-agent-token-0123456789';

export interface StubRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | null;
}
export interface StubReply {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
}
type Handler = (req: StubRequest) => StubReply | Promise<StubReply>;

/** 可编程的桩 Agent 服务：按测试设置的处理函数应答，并记录所有请求。 */
export async function startStub() {
  const requests: StubRequest[] = [];
  let handler: Handler = () => ({ status: 500, json: {} });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const r: StubRequest = {
        method: req.method!,
        path: req.url!,
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      };
      requests.push(r);
      void Promise.resolve(handler(r)).then(async (reply) => {
        if (reply.delayMs) await new Promise((x) => setTimeout(x, reply.delayMs));
        if (res.destroyed) return;
        res.writeHead(reply.status ?? 200, {
          'content-type': 'application/json',
          ...(reply.headers ?? {}),
        });
        res.end(JSON.stringify(reply.json ?? {}));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    requests,
    set(h: Handler) {
      handler = h;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export const syncOk = (req: StubRequest, text = '文案结果') => ({
  status: 200,
  json: {
    protocolVersion: 'marketplace-http-v1',
    invocationId: req.body!.invocationId,
    status: 'SUCCEEDED',
    output: { text, artifacts: [], simulated: true },
  },
});

export const asyncAccepted = (req: StubRequest, taskId = 'task_1', pollAfterMs = 1000) => ({
  status: 202,
  json: {
    protocolVersion: 'marketplace-http-v1',
    invocationId: req.body!.invocationId,
    externalTaskId: taskId,
    status: 'ACCEPTED',
    pollAfterMs,
  },
});

export const taskStatus = (
  invocationId: string,
  status: string,
  extra: Record<string, unknown> = {},
) => ({
  status: 200,
  json: {
    protocolVersion: 'marketplace-http-v1',
    invocationId,
    externalTaskId: 'task_1',
    updatedAt: new Date().toISOString(),
    status,
    ...extra,
  },
});

export function makeDeps(
  db: PrismaClient,
  storageDir: string,
  publicApiBaseUrl = 'http://api.test/api/v1',
): ExecDeps {
  const wrapper = credentials.createEnvKeyWrapper(MASTER);
  const client = new SafeHttpClient({ policy: { allowInsecure: true } });
  const gateway = new AgentGateway({
    client,
    credentials: {
      async resolve(target) {
        const v = await db.agentVersion.findUniqueOrThrow({
          where: { id: target.agentVersionId! },
          select: { credentialRef: true },
        });
        return credentials.resolveForInvocation(
          db,
          wrapper,
          v.credentialRef!,
          target.agentVersionId!,
        );
      },
    },
  });
  return {
    db,
    gateway,
    client,
    storage: new LocalStorageDriver(storageDir),
    logger: pino({ level: 'silent' }),
    attachmentKey: attachmentUrlKey(MASTER),
    artifactKey: artifactUrlKey(MASTER),
    publicApiBaseUrl,
    credentialWrapper: wrapper,
  };
}

export interface AgentOpts {
  mode?: 'sync' | 'async';
  idempotent?: boolean;
  timeoutSeconds?: number;
  maxConcurrency?: number;
  credits?: number;
  /** 声明的能力（默认 text.copywrite），输入格式都要求 prompt 字符串 */
  capabilities?: string[];
  /** 按能力覆盖输入格式 */
  inputSchemas?: Record<string, Record<string, unknown>>;
  /** 20：注册取消地址（异步）、声明允许流式片段 */
  cancel?: boolean;
  streaming?: boolean;
  /** 21：数据政策（默认 task-input-only） */
  dataPolicy?: string;
}

/** 已发布的外部 Agent：Endpoint 指向桩服务，凭据加密保存并授权给 127.0.0.1。 */
export async function publishAgent(db: PrismaClient, base: string, o: AgentOpts = {}) {
  await registry.seedCapabilities(db);
  const dev = await db.user.create({
    data: {
      email: `dev-${randomUUID()}@example.com`,
      passwordHash: 'x',
      nickname: 'dev',
      roles: ['USER', 'DEVELOPER'],
      developerProfile: {
        create: {
          displayName: `服务方 ${randomUUID().slice(0, 6)}`,
          displayNameKey: randomUUID(),
          contactEmail: 'd@example.com',
          serviceIntro: '测试',
          status: 'APPROVED',
        },
      },
    },
  });
  const agent = await db.agent.create({
    data: { developerId: dev.id, name: '桩服务', draft: {}, draftStatus: 'CLEAN' },
  });
  const cred = await credentials.putCredential(db, credentials.createEnvKeyWrapper(MASTER), {
    developerId: dev.id,
    agentId: agent.id,
    host: '127.0.0.1',
    secret: TOKEN,
    expectedRevision: 0,
  });
  const mode = o.mode ?? 'sync';
  const timeoutSeconds = o.timeoutSeconds ?? 30;
  const c = o.credits ?? 100;
  const version = await db.agentVersion.create({
    data: {
      agentId: agent.id,
      version: 1,
      snapshot: {
        name: '桩服务',
        idempotencySupported: o.idempotent ?? true,
        allowedArtifactTypes: ['text', 'image'],
        timeoutSeconds,
        ...(o.streaming ? { streamingAllowed: true } : {}),
      },
      protocolVersion: 'marketplace-http-v1',
      executionMode: mode,
      visibility: 'PUBLIC',
      priceMode: c > 0 ? 'fixed' : 'free',
      priceCredits: c,
      limits: { maxConcurrency: o.maxConcurrency ?? 5, timeoutSeconds },
      dataPolicy: o.dataPolicy ?? 'task-input-only',
      credentialRef: cred.credentialRef,
      endpoint: {
        create: {
          agentId: agent.id,
          executeUrl: `${base}/agents/x/tasks`,
          healthUrl: `${base}/health`,
          statusUrlTemplate: mode === 'async' ? `${base}/agents/x/tasks/{externalTaskId}` : null,
          cancelUrlTemplate: o.cancel ? `${base}/agents/x/tasks/{externalTaskId}/cancel` : null,
          host: new URL(base).host,
        },
      },
      capabilities: {
        create: (o.capabilities ?? ['text.copywrite']).map((capabilityId) => ({
          capabilityId,
          inputSchema: (o.inputSchemas?.[capabilityId] ?? {
            type: 'object',
            required: ['prompt'],
            properties: { prompt: { type: 'string' } },
          }) as Prisma.InputJsonValue,
          outputSchema: {},
        })),
      },
    },
  });
  await db.agent.update({
    where: { id: agent.id },
    data: { status: 'PUBLISHED', currentVersionId: version.id, visibility: 'PUBLIC' },
  });
  return { agentId: agent.id, versionId: version.id, priceVersionId: version.priceVersionId! };
}

/** 与 API 受理相同的数据：报价、任务、冻结、Run、子任务、分配、节点（READY）、外发确认、Outbox。 */
export async function acceptJob(
  db: PrismaClient,
  a: { agentId: string; versionId: string; priceVersionId: string },
  o: {
    budget?: number;
    attachmentIds?: string[];
    confirmedAttachmentIds?: string[];
    ownerId?: string;
    /** 21：任务模式（默认 AGENT：指定服务）与下单时是否允许自动切换 */
    mode?: 'AGENT' | 'AUTO';
    allowAutoSwitch?: boolean;
  } = {},
) {
  const mode = o.mode ?? 'AGENT';
  const budget = o.budget ?? 200;
  const ownerId =
    o.ownerId ??
    (
      await db.user.create({
        data: { email: `u-${randomUUID()}@example.com`, passwordHash: 'x', nickname: 'u' },
      })
    ).id;
  if (!o.ownerId) await credits.openAccount(db, ownerId, 1000);
  const attachments = o.attachmentIds ?? [];
  const confirmed = o.confirmedAttachmentIds ?? attachments;
  const recipients = [
    {
      agentId: a.agentId,
      agentName: '桩服务',
      developerName: 'dev',
      dataPolicy: 'task-input-only',
      fields: ['prompt'],
      attachments: confirmed.map((id) => ({ id, filename: 'f' })),
    },
  ];
  return db.$transaction(async (tx) => {
    const quote = await tx.quote.create({
      data: {
        ownerId,
        title: '文案',
        description: '写文案',
        mode,
        input: { prompt: '咖啡' },
        attachmentIds: attachments,
        inputDigest: 'x',
        budgetCredits: budget,
        serviceCredits: 100,
        platformFee: 10,
        total: 110,
        feeRuleVersion: 1,
        dataRecipients: recipients as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + 60_000),
        status: 'USED',
        items: {
          create: {
            subtaskKey: 'main',
            capabilityId: 'text.copywrite',
            agentId: a.agentId,
            agentVersionId: a.versionId,
            priceVersionId: a.priceVersionId,
            serviceCredits: 100,
          },
        },
      },
      include: { items: true },
    });
    const job = await tx.job.create({
      data: {
        ownerId,
        title: '文案',
        description: '写文案',
        mode,
        input: { prompt: '咖啡' },
        attachmentIds: attachments,
        budgetCredits: budget,
        quoteId: quote.id,
      },
    });
    const runId = randomUUID();
    const { hold } = await credits.hold(
      tx,
      ownerId,
      budget,
      { jobId: job.id, quoteId: quote.id, runId },
      `job-run:${runId}`,
    );
    await tx.run.create({
      data: { id: runId, jobId: job.id, runNo: 1, quoteId: quote.id, holdId: hold.id },
    });
    await tx.job.update({ where: { id: job.id }, data: { currentRunId: runId } });
    const subtask = await tx.subtask.create({
      data: { jobId: job.id, key: 'main', capabilityId: 'text.copywrite' },
    });
    const assignment = await tx.taskAssignment.create({
      data: {
        subtaskId: subtask.id,
        runId,
        quoteItemId: quote.items[0]!.id,
        agentId: a.agentId,
        agentVersionId: a.versionId,
        status: 'ACCEPTED',
        acceptedAt: new Date(),
      },
    });
    const node = await tx.nodeRun.create({
      data: {
        runId,
        nodeKey: 'main',
        assignmentId: assignment.id,
        status: 'READY',
        readyAt: new Date(),
      },
    });
    await tx.dataConsent.create({
      data: {
        jobId: job.id,
        runId,
        quoteId: quote.id,
        recipients: recipients as Prisma.InputJsonValue,
        allowAutoSwitch: o.allowAutoSwitch ?? false,
      },
    });
    if (attachments.length)
      await tx.attachment.updateMany({
        where: { id: { in: attachments } },
        data: { jobId: job.id },
      });
    await runs.appendRunEvent(tx, runId, 'job.queued', { status: 'QUEUED' });
    await runs.enqueueOutbox(
      tx,
      'agent-dispatch',
      { kind: 'dispatch', nodeRunId: node.id },
      `dispatch:${node.id}`,
    );
    return { ownerId, jobId: job.id, runId, nodeRunId: node.id, holdId: hold.id };
  });
}

export async function stateOf(
  db: PrismaClient,
  ids: { runId: string; jobId: string; nodeRunId: string; holdId: string },
) {
  const [run, job, node, hold, inv] = await Promise.all([
    db.run.findUniqueOrThrow({ where: { id: ids.runId } }),
    db.job.findUniqueOrThrow({ where: { id: ids.jobId } }),
    db.nodeRun.findUniqueOrThrow({ where: { id: ids.nodeRunId } }),
    db.creditHold.findUniqueOrThrow({ where: { id: ids.holdId } }),
    db.agentInvocation.findUnique({
      where: { nodeRunId: ids.nodeRunId },
      include: { attempts: true },
    }),
  ]);
  const lease = inv ? await db.serviceLease.findUnique({ where: { invocationId: inv.id } }) : null;
  return { run, job, node, hold, inv, lease };
}

/**
 * 与 API 模板受理相同的数据（15）：工作流版本、报价（每个 Agent 节点一项）、任务、冻结、
 * Run（冻结版本与总期限）、节点 PENDING + 冻结定义、按节点的外发确认，投递编排器启动。
 * 所有节点使用同一个服务（测试按请求体区分节点）。
 */
export async function acceptTemplate(
  db: PrismaClient,
  a: { agentId: string; versionId: string; priceVersionId: string },
  def: WorkflowDefinition,
  o: {
    input?: Record<string, unknown>;
    budget?: number;
    maxMs?: number;
    nodeTimeoutSeconds?: number;
    attachmentIds?: string[];
    /** 21：下单时允许自动切换 */
    allowAutoSwitch?: boolean;
  } = {},
) {
  const wf = compileWorkflow(def);
  const input = o.input ?? { prompt: '咖啡' };
  const budget = o.budget ?? 1000;
  const attachments = o.attachmentIds ?? [];
  const owner = await db.user.create({
    data: { email: `u-${randomUUID()}@example.com`, passwordHash: 'x', nickname: 'u' },
  });
  await credits.openAccount(db, owner.id, 5000);
  const workflow = await db.workflow.create({
    data: { key: `t-${randomUUID()}`, name: def.name, builtin: true },
  });
  const version = await db.workflowVersion.create({
    data: {
      workflowId: workflow.id,
      version: 1,
      definition: def as unknown as Prisma.InputJsonValue,
    },
  });
  const timeoutS = o.nodeTimeoutSeconds ?? 30;
  const recipients = wf.agents.map((n) => ({
    agentId: a.agentId,
    agentName: '桩服务',
    developerName: 'dev',
    dataPolicy: 'task-input-only',
    fields: ['prompt'],
    attachments: n.data.attachments ? attachments.map((id) => ({ id, filename: 'f' })) : [],
    nodeId: n.id,
    nodeLabel: n.data.label ?? n.id,
  }));
  return db.$transaction(async (tx) => {
    const quote = await tx.quote.create({
      data: {
        ownerId: owner.id,
        title: '模板',
        description: '模板任务',
        mode: 'TEMPLATE',
        workflowVersionId: version.id,
        input: input as Prisma.InputJsonValue,
        attachmentIds: attachments,
        inputDigest: 'x',
        budgetCredits: budget,
        serviceCredits: 100 * wf.agents.length,
        platformFee: 10,
        total: 100 * wf.agents.length + 10,
        feeRuleVersion: 1,
        dataRecipients: recipients as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + 60_000),
        status: 'USED',
        items: {
          create: wf.agents.map((n) => ({
            subtaskKey: n.id,
            capabilityId: n.data.capabilityId,
            agentId: a.agentId,
            agentVersionId: a.versionId,
            priceVersionId: a.priceVersionId,
            serviceCredits: 100,
          })),
        },
      },
      include: { items: true },
    });
    const job = await tx.job.create({
      data: {
        ownerId: owner.id,
        title: '模板',
        description: '模板任务',
        mode: 'TEMPLATE',
        input: input as Prisma.InputJsonValue,
        attachmentIds: attachments,
        budgetCredits: budget,
        quoteId: quote.id,
      },
    });
    const runId = randomUUID();
    const { hold } = await credits.hold(
      tx,
      owner.id,
      budget,
      { jobId: job.id, quoteId: quote.id, runId },
      `job-run:${runId}`,
    );
    const deadlineAt = new Date(
      Date.now() + workflowDeadlineMs(wf, () => timeoutS * 1000, o.maxMs ?? 30 * 60_000),
    );
    await tx.run.create({
      data: {
        id: runId,
        jobId: job.id,
        runNo: 1,
        quoteId: quote.id,
        holdId: hold.id,
        workflowVersionId: version.id,
        deadlineAt,
      },
    });
    await tx.job.update({ where: { id: job.id }, data: { currentRunId: runId } });
    await runs.appendRunEvent(tx, runId, 'job.queued', { status: 'QUEUED' });
    const nodes: Record<string, string> = {};
    for (const n of wf.agents) {
      const item = quote.items.find((i) => i.subtaskKey === n.id)!;
      const subtask = await tx.subtask.create({
        data: { jobId: job.id, key: n.id, capabilityId: n.data.capabilityId },
      });
      const assignment = await tx.taskAssignment.create({
        data: {
          subtaskId: subtask.id,
          runId,
          quoteItemId: item.id,
          agentId: a.agentId,
          agentVersionId: a.versionId,
          status: 'ACCEPTED',
          acceptedAt: new Date(),
        },
      });
      const node = await tx.nodeRun.create({
        data: {
          runId,
          nodeKey: n.id,
          assignmentId: assignment.id,
          status: 'PENDING',
          definition: {
            label: n.data.label ?? null,
            capabilityId: n.data.capabilityId,
            agentId: a.agentId,
            agentVersionId: a.versionId,
            agentVersion: 1,
            priceVersionId: a.priceVersionId,
            serviceCredits: 100,
            inputMapping: n.data.inputMapping,
            required: n.data.required !== false,
            attachments: n.data.attachments === true,
            timeoutSeconds: n.data.timeoutSeconds ?? timeoutS,
            deps: n.deps,
          } as Prisma.InputJsonValue,
        },
      });
      nodes[n.id] = node.id;
      await runs.appendRunEvent(tx, runId, 'assignment.accepted', { nodeId: n.id });
    }
    await runs.enqueueAdvance(tx, runId, 'start');
    await tx.dataConsent.create({
      data: {
        jobId: job.id,
        runId,
        quoteId: quote.id,
        recipients: recipients as Prisma.InputJsonValue,
        allowAutoSwitch: o.allowAutoSwitch ?? false,
      },
    });
    if (attachments.length)
      await tx.attachment.updateMany({
        where: { id: { in: attachments } },
        data: { jobId: job.id },
      });
    return {
      ownerId: owner.id,
      jobId: job.id,
      runId,
      holdId: hold.id,
      nodes,
      versionId: version.id,
    };
  });
}
