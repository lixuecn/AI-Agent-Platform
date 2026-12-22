import type { INestApplication } from '@nestjs/common';
import type request from 'supertest';
import { expect } from 'vitest';
import { IDEMPOTENCY_HEADER } from '@agent-studio/contracts';
import { pricing, runs, workflows } from '@agent-studio/database';
import { type Client, prismaOf, registerUser, resetState } from './helpers.js';
import { insertPublished } from './market-fixtures.js';
import { seedCapabilities } from './registry-helpers.js';

/** 16 验收测试共用：用户、服务方、下单与模拟执行结束（直接走 13/15 的 Run 收尾函数）。 */
export interface Ctx {
  app: INestApplication;
  user: Client;
  devId: string;
}

let n = 0;

export async function setup(app: INestApplication, tag: string): Promise<Ctx> {
  await resetState(app);
  await seedCapabilities(app);
  const db = prismaOf(app);
  await pricing.ensureDefaultFeeRule(db);
  await workflows.seedWorkflowTemplates(db);
  n += 1;
  const user = await registerUser(app, `${tag}-${n}-${Date.now()}@example.com`);
  const dev = await db.user.create({
    data: {
      email: `${tag}-dev-${n}-${Date.now()}@example.com`,
      passwordHash: 'x',
      nickname: 'dev',
      roles: ['USER', 'DEVELOPER'],
      developerProfile: {
        create: {
          displayName: `服务方 ${tag} ${n}`,
          displayNameKey: `${tag}-dev-${n}-${Date.now()}`,
          contactEmail: 'dev@example.com',
          serviceIntro: '测试',
          status: 'APPROVED',
        },
      },
    },
  });
  return { app, user, devId: dev.id };
}

export const publish = async (
  c: Ctx,
  credits: number,
  o: { capabilityId?: string; name?: string } = {},
) =>
  (
    await insertPublished(prismaOf(c.app), c.devId, 1, {
      credits,
      ...(o.capabilityId ? { capabilityId: o.capabilityId } : {}),
      name: () => o.name ?? `服务 ${credits}`,
    })
  )[0]!;

/** 指定服务下单：返回 jobId / runId */
export async function orderAgent(
  c: Ctx,
  agentId: string,
  budget: number,
  who: Client = c.user,
): Promise<{ jobId: string; runId: string }> {
  const q = await who.post('/api/v1/jobs/quote').send({
    title: '写一段文案',
    description: '为新品写一段文案',
    mode: 'agent',
    agentId,
    input: { prompt: '新品咖啡' },
    budgetCredits: budget,
  });
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const r = await who
    .post('/api/v1/jobs')
    .set(IDEMPOTENCY_HEADER, `order-${Date.now()}-${Math.random()}`)
    .send({
      quoteId: q.body.quoteId,
      budgetCredits: budget,
      confirmedDataRecipients: q.body.dataRecipients.map((x: { agentId: string }) => x.agentId),
    });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body;
}

/** 模板下单（copy-image：copy → image） */
export async function orderTemplate(
  c: Ctx,
  budget: number,
): Promise<{ jobId: string; runId: string }> {
  const db = prismaOf(c.app);
  const wf = await db.workflow.findUniqueOrThrow({ where: { key: 'copy-image' } });
  const q = await c.user.post('/api/v1/jobs/quote').send({
    title: '图文素材',
    description: '为新品生成文案与配图',
    mode: 'template',
    workflowId: wf.id,
    input: { prompt: '新品咖啡' },
    budgetCredits: budget,
  });
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const r = await c.user
    .post('/api/v1/jobs')
    .set(IDEMPOTENCY_HEADER, `tpl-${Date.now()}-${Math.random()}`)
    .send({
      quoteId: q.body.quoteId,
      budgetCredits: budget,
      confirmedDataRecipients: [
        ...new Set(q.body.dataRecipients.map((x: { agentId: string }) => x.agentId)),
      ],
    });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body;
}

/**
 * 模拟执行：指定节点成功（不传则全部成功），然后 Run 成功 / 失败 / 取消收尾（13/15 收尾函数）。
 * 模板节点从 PENDING 起步，先转 READY。
 */
export async function finish(
  c: Ctx,
  runId: string,
  end: 'succeed' | 'fail' | 'cancel' = 'succeed',
  succeedNodes?: string[],
): Promise<void> {
  const db = prismaOf(c.app);
  await db.$transaction(async (tx) => {
    const run = (await runs.lockRun(tx, runId))!;
    await runs.transition(tx, 'run', runId, 'RUNNING', { startedAt: new Date() });
    await runs.transition(tx, 'job', run.jobId, 'RUNNING');
    const nodes = await tx.nodeRun.findMany({ where: { runId } });
    for (const node of nodes) {
      if (succeedNodes && !succeedNodes.includes(node.nodeKey)) continue;
      await runs.transition(tx, 'nodeRun', node.id, 'READY');
      await runs.transition(tx, 'nodeRun', node.id, 'RUNNING', { startedAt: new Date() });
      await runs.transition(tx, 'nodeRun', node.id, 'SUCCEEDED', { finishedAt: new Date() });
    }
    if (end === 'succeed') await runs.succeedRun(tx, run);
    else if (end === 'fail')
      await runs.failRun(tx, run, { errorCode: 'NODE_FAILED', message: '节点失败' });
    else {
      // 用户取消：请求取消 → 取消收尾（没有在途调用）
      await runs.transition(tx, 'run', runId, 'CANCEL_REQUESTED');
      expect(await runs.cancelRun(tx, run)).toBe('CANCELLED');
    }
  });
}

export const balance = (
  c: Ctx,
  userId = c.user.userId,
): Promise<{ available: number; held: number }> =>
  prismaOf(c.app).creditAccount.findUniqueOrThrow({
    where: { userId },
    select: { available: true, held: true },
  });

/**
 * 提交验收决定。没有显式给出 runId / settleCredits 时按当前验收面板补齐（模拟用户确认当前页面显示的交付）；
 * 绑定校验本身由专门用例显式传入过期值验证。
 */
export async function review(
  who: Client,
  jobId: string,
  body: Record<string, unknown>,
  key?: string,
): Promise<request.Response> {
  const full = { ...body };
  if (
    full.runId === undefined ||
    (full.decision === 'accept' && full.settleCredits === undefined)
  ) {
    const view = await who.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    if (view.status === 200) {
      full.runId ??= view.body.runId ?? undefined;
      if (full.decision === 'accept') full.settleCredits ??= view.body.settleCredits;
    }
  }
  const req = who.post(`/api/v1/jobs/${jobId}/review`);
  return (key === undefined ? req : req.set(IDEMPOTENCY_HEADER, key)).send(full);
}

export async function redo(
  who: Client,
  jobId: string,
  heldCredits: number,
  key?: string,
  runId?: string,
): Promise<request.Response> {
  let rid = runId;
  if (rid === undefined) {
    const view = await who.agent.get(`/api/v1/jobs/${jobId}/acceptance`);
    rid = view.body.runId ?? undefined;
  }
  const req = who.post(`/api/v1/jobs/${jobId}/redo`);
  return (key === undefined ? req : req.set(IDEMPOTENCY_HEADER, key)).send({
    runId: rid,
    heldCredits,
  });
}

export const REASON = '成果与需求不符，缺少关键卖点描述';

export const eventTypes = async (c: Ctx, runId: string) =>
  (
    await prismaOf(c.app).runEvent.findMany({
      where: { runId },
      orderBy: { seq: 'asc' },
      select: { type: true },
    })
  ).map((e) => e.type);
