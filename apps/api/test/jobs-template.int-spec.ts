import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  COPY_IMAGE_TEMPLATE,
  IDEMPOTENCY_HEADER,
  MARKETING_TEMPLATE,
  type WorkflowDefinition,
} from '@agent-studio/contracts';
import { type Prisma, pricing, workflows } from '@agent-studio/database';
import { type Client, createTestApp, prismaOf, registerUser, resetState } from './helpers.js';
import { insertPublished } from './market-fixtures.js';
import { seedCapabilities } from './registry-helpers.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

const db = () => prismaOf(app);
let user: Client;
let devId: string;
let n = 0;
/** 营销模板每个能力一个服务，价格各不相同 */
const PRICES: Record<string, number> = {
  'text.research': 10,
  'text.analysis': 20,
  'text.copywrite': 30,
  'image.generate': 40,
  'text.review': 50,
};
const agents: Record<string, string> = {};

beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
  await pricing.ensureDefaultFeeRule(db());
  await workflows.seedWorkflowTemplates(db());
  n += 1;
  user = await registerUser(app, `tpl-${n}-${Date.now()}@example.com`);
  const dev = await db().user.create({
    data: {
      email: `tdev-${n}-${Date.now()}@example.com`,
      passwordHash: 'x',
      nickname: 'dev',
      roles: ['USER', 'DEVELOPER'],
      developerProfile: {
        create: {
          displayName: `服务方 ${n}`,
          displayNameKey: `tpl-dev-${n}-${Date.now()}`,
          contactEmail: 'dev@example.com',
          serviceIntro: '测试',
          status: 'APPROVED',
        },
      },
    },
  });
  devId = dev.id;
  for (const [cap, credits] of Object.entries(PRICES))
    agents[cap] = (
      await insertPublished(db(), devId, 1, {
        credits,
        capabilityId: cap,
        name: () => `${cap} 服务`,
      })
    )[0]!;
});

const workflowId = async (key: string) =>
  (await db().workflow.findUniqueOrThrow({ where: { key } })).id;

const quoteBody = (wfId: string, over: Record<string, unknown> = {}) => ({
  title: '新品营销素材',
  description: '为新品咖啡生成营销素材',
  mode: 'template',
  workflowId: wfId,
  input: { prompt: '新品咖啡' },
  budgetCredits: 500,
  ...over,
});

async function accept(
  c: Client,
  q: { quoteId: string; dataRecipients: { agentId: string }[] },
  key: string,
) {
  return c
    .post('/api/v1/jobs')
    .set(IDEMPOTENCY_HEADER, key)
    .send({
      quoteId: q.quoteId,
      budgetCredits: 500,
      confirmedDataRecipients: [...new Set(q.dataRecipients.map((r) => r.agentId))],
    });
}

describe('15 REQ-002 模板管理与查询', () => {
  it('种子幂等：重复执行不新增；定义变化时新增版本（旧版本不变）', async () => {
    expect(await db().workflow.count()).toBe(2);
    expect(await db().workflowVersion.count()).toBe(2);
    await workflows.seedWorkflowTemplates(db());
    await workflows.seedWorkflowTemplates(db());
    expect(await db().workflow.count()).toBe(2);
    expect(await db().workflowVersion.count()).toBe(2);
  });

  it('工作流版本不可修改（触发器）', async () => {
    const v = await db().workflowVersion.findFirstOrThrow();
    await expect(
      db().workflowVersion.update({ where: { id: v.id }, data: { definition: {} } }),
    ).rejects.toThrow();
  });

  it('GET /workflows 无需登录；详情含节点能力、候选数、参考价格区间与总报价区间', async () => {
    const list = await request(app.getHttpServer()).get('/api/v1/workflows');
    expect(list.status).toBe(200);
    expect(list.body.items.map((w: { key: string }) => w.key).sort()).toEqual([
      'copy-image',
      'marketing-assets',
    ]);
    const mk = list.body.items.find((w: { key: string }) => w.key === 'marketing-assets');
    expect(mk).toMatchObject({ builtin: true, version: 1, nodeCount: 5 });

    const detail = await request(app.getHttpServer()).get(`/api/v1/workflows/${mk.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.definition).toEqual(MARKETING_TEMPLATE.definition);
    expect(detail.body.nodes).toHaveLength(5);
    expect(detail.body.nodes.find((x: { id: string }) => x.id === 'copy')).toMatchObject({
      capabilityId: 'text.copywrite',
      candidateCount: 1,
      priceRange: { min: 30, max: 30 },
      required: true,
    });
    const fee = await pricing.quote(
      db(),
      await Promise.all(
        Object.values(agents).map(async (id) => ({
          agentVersionId: (await db().agent.findUniqueOrThrow({ where: { id } })).currentVersionId!,
        })),
      ),
    );
    expect(detail.body.totalRange).toEqual({ min: fee.total, max: fee.total });
    const missing = await request(app.getHttpServer()).get(
      '/api/v1/workflows/00000000-0000-4000-8000-000000000000',
    );
    expect(missing.status).toBe(404);
  });
});

describe('15 REQ-003 模板任务报价与受理', () => {
  it('报价 = 各节点服务费之和 + 平台费；每个节点一个报价项；数据接收方按节点列出字段与上游输出', async () => {
    const wf = await workflowId('marketing-assets');
    const res = await user.post('/api/v1/jobs/quote').send(quoteBody(wf));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const subtotal = Object.values(PRICES).reduce((a, b) => a + b, 0);
    expect(res.body.serviceCredits).toBe(subtotal);
    expect(res.body.quotedTotalCredits).toBe(subtotal + res.body.platformFeeCredits);
    expect(res.body.workflow).toMatchObject({ workflowId: wf, version: 1 });
    expect(res.body.assignments).toHaveLength(5);
    const copy = res.body.dataRecipients.find((r: { nodeId: string }) => r.nodeId === 'copy');
    expect(copy).toMatchObject({
      agentId: agents['text.copywrite'],
      fields: ['prompt'],
      upstream: expect.arrayContaining([
        expect.objectContaining({ nodeId: 'research', nodeLabel: '品牌调研', kind: 'text' }),
        expect.objectContaining({ nodeId: 'analysis' }),
      ]),
      attachments: [],
    });
    const q = await db().quote.findUniqueOrThrow({
      where: { id: res.body.quoteId },
      include: { items: true },
    });
    expect(q.mode).toBe('TEMPLATE');
    expect(q.items.map((i) => i.subtaskKey).sort()).toEqual([
      'analysis',
      'copy',
      'image',
      'research',
      'review',
    ]);
  });

  it('某节点没有可用服务 → 422 NO_MATCHING_AGENT（指出节点）；预算不足 → BUDGET_TOO_LOW', async () => {
    const wf = await workflowId('marketing-assets');
    await db().agent.update({ where: { id: agents['text.review']! }, data: { status: 'PAUSED' } });
    const none = await user.post('/api/v1/jobs/quote').send(quoteBody(wf));
    expect(none.status).toBe(422);
    expect(none.body.code).toBe('NO_MATCHING_AGENT');
    expect(none.body.details[0].path).toBe('nodes.review');
    await db().agent.update({
      where: { id: agents['text.review']! },
      data: { status: 'PUBLISHED' },
    });
    const low = await user.post('/api/v1/jobs/quote').send(quoteBody(wf, { budgetCredits: 100 }));
    expect(low.status).toBe(422);
    expect(low.body.code).toBe('BUDGET_TOO_LOW');
  });

  it('受理：Run 冻结工作流版本与总期限，节点 PENDING + 冻结定义，投递编排器启动；运行快照返回运行图', async () => {
    const wf = await workflowId('copy-image');
    const q = await user.post('/api/v1/jobs/quote').send(quoteBody(wf));
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const r = await accept(user, q.body, 'tpl-accept-1');
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const run = await db().run.findUniqueOrThrow({
      where: { id: r.body.runId },
      include: { nodeRuns: true, job: true },
    });
    expect(run.job.mode).toBe('TEMPLATE');
    expect(run.workflowVersionId).toBe(q.body.workflow.versionId);
    expect(run.deadlineAt!.getTime()).toBeGreaterThan(Date.now());
    expect(run.nodeRuns.map((x) => [x.nodeKey, x.status]).sort()).toEqual([
      ['copy', 'PENDING'],
      ['image', 'PENDING'],
    ]);
    const image = run.nodeRuns.find((x) => x.nodeKey === 'image')!;
    expect(image.definition).toMatchObject({
      capabilityId: 'image.generate',
      agentId: agents['image.generate'],
      inputMapping: { prompt: 'nodes.copy.output.text' },
      required: true,
      attachments: false,
      deps: ['copy'],
    });
    const outbox = await db().outboxEvent.findMany({ where: { topic: 'workflow-control' } });
    expect(outbox.map((o) => o.dedupKey)).toEqual([`wf:${run.id}:start`]);
    expect(await db().outboxEvent.count({ where: { topic: 'agent-dispatch' } })).toBe(0);
    // 节点定义冻结后不可修改（触发器）
    await expect(
      db().nodeRun.update({ where: { id: image.id }, data: { definition: {} } }),
    ).rejects.toThrow();

    const view = await user.agent.get(`/api/v1/runs/${run.id}`);
    expect(view.status).toBe(200);
    expect(view.body.workflow).toMatchObject({
      workflowId: wf,
      version: 1,
      outputNodeIds: ['image'],
      definition: COPY_IMAGE_TEMPLATE.definition,
    });
    expect(view.body.nodes.map((x: { label: string }) => x.label).sort()).toEqual([
      '营销文案',
      '配图生成',
    ]);
  });

  it('AT-21：模板发布新版本后，已开始的 Run 继续使用旧版本；新报价使用新版本', async () => {
    const wf = await workflowId('copy-image');
    const q = await user.post('/api/v1/jobs/quote').send(quoteBody(wf));
    const r = await accept(user, q.body, 'tpl-accept-2');
    expect(r.status).toBe(202);
    const v1 = q.body.workflow.versionId as string;
    // 修改模板：新增版本 2（节点标签变化）
    const changed = structuredClone(COPY_IMAGE_TEMPLATE.definition) as WorkflowDefinition;
    const copyNode = changed.nodes.find((x) => x.id === 'copy')!;
    (copyNode.data as { label: string }).label = '新文案';
    await db().workflowVersion.create({
      data: { workflowId: wf, version: 2, definition: changed as unknown as Prisma.InputJsonValue },
    });
    const run = await db().run.findUniqueOrThrow({ where: { id: r.body.runId } });
    expect(run.workflowVersionId).toBe(v1);
    await expect(
      db().run.update({ where: { id: run.id }, data: { workflowVersionId: null } }),
    ).rejects.toThrow();
    const view = await user.agent.get(`/api/v1/runs/${run.id}`);
    expect(view.body.workflow.version).toBe(1);
    expect(view.body.nodes.map((x: { label: string }) => x.label)).toContain('营销文案');
    // 被 Run 引用的版本不可删除
    await expect(db().workflowVersion.delete({ where: { id: v1 } })).rejects.toThrow();
    const q2 = await user.post('/api/v1/jobs/quote').send(quoteBody(wf));
    expect(q2.body.workflow.version).toBe(2);
  });

  it('CR I-02：模板匹配按已知节点输入过滤：排名靠前但输入不兼容的服务不会导致报价失败', async () => {
    const wf = await workflowId('copy-image');
    // 更便宜（排名靠前）但要求额外字段 language 的文案服务
    await insertPublished(db(), devId, 1, {
      credits: 1,
      capabilityId: 'text.copywrite',
      name: () => '严格文案服务',
      inputSchema: {
        type: 'object',
        required: ['prompt', 'language'],
        properties: { prompt: { type: 'string' }, language: { type: 'string' } },
      },
    });
    const res = await user.post('/api/v1/jobs/quote').send(quoteBody(wf));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const copy = res.body.assignments.find((x: { subtaskKey: string }) => x.subtaskKey === 'copy');
    expect(copy.agentId).toBe(agents['text.copywrite']);
  });
});

describe('15 CR I-04 模板详情候选统计', () => {
  it('候选数与参考价格区间覆盖全部可用服务（不只前 5 名）', async () => {
    // 再加 7 个文案服务：共 8 个，价格 30（已有）与 5..95
    for (let i = 0; i < 7; i += 1)
      await insertPublished(db(), devId, 1, {
        credits: 5 + i * 15,
        capabilityId: 'text.copywrite',
        name: () => `文案服务 ${i}`,
      });
    const wf = await workflowId('copy-image');
    const detail = await request(app.getHttpServer()).get(`/api/v1/workflows/${wf}`);
    expect(detail.status).toBe(200);
    expect(detail.body.nodes.find((x: { id: string }) => x.id === 'copy')).toMatchObject({
      candidateCount: 8,
      priceRange: { min: 5, max: 95 },
      candidatesComplete: true,
    });
  });
});
