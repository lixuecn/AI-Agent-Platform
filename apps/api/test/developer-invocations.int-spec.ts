import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IDEMPOTENCY_HEADER, MATCH_QUALITY_PRIOR } from '@agent-studio/contracts';
import { pricing } from '@agent-studio/database';
import { rollupMetrics } from '@agent-studio/service-governance';
import { MatchingService } from '../src/scheduler/matching/matching.service.js';
import { type Client, createTestApp, prismaOf, registerUser, resetState } from './helpers.js';
import { insertPublished } from './market-fixtures.js';
import { developer, seedCapabilities, withRoles } from './registry-helpers.js';

/** 10 REQ-003/REQ-004：监控页调用指标、开发者调用记录（摘要字段、归属隔离）。 */
const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let n = 0;
let dev: Client;
let user: Client;
let agentId: string;
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
  await pricing.ensureDefaultFeeRule(prismaOf(app));
  n += 1;
  dev = await developer(app, `inv-dev-${n}@example.com`);
  user = await registerUser(app, `inv-user-${n}@example.com`);
  agentId = (
    await insertPublished(prismaOf(app), dev.userId, 1, {
      credits: 10,
      name: () => '调用记录服务',
    })
  )[0]!;
});

const db = () => prismaOf(app);

/** 用户经 API 发布任务（Run、节点由 13 受理创建），再直接写一条指定状态的调用。 */
async function invoked(status: 'SUCCEEDED' | 'FAILED' | 'PREPARED', at: Date, errorCode?: string) {
  const q = await user.post('/api/v1/jobs/quote').send({
    title: '写一段文案',
    description: '为新品写一段文案',
    mode: 'agent',
    agentId,
    input: { prompt: '机密输入：新品咖啡' },
    budgetCredits: 100,
  });
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const r = await user
    .post('/api/v1/jobs')
    .set(IDEMPOTENCY_HEADER, randomUUID())
    .send({
      quoteId: q.body.quoteId,
      budgetCredits: 100,
      confirmedDataRecipients: [agentId],
    });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  const node = await db().nodeRun.findFirstOrThrow({
    where: { runId: r.body.runId as string },
    include: { assignment: true },
  });
  return db().agentInvocation.create({
    data: {
      nodeRunId: node.id,
      agentId,
      agentVersionId: node.assignment.agentVersionId,
      idempotencyKey: randomUUID(),
      inputDigest: 'x',
      status,
      attemptCount: status === 'PREPARED' ? 0 : 1,
      deadline: new Date(at.getTime() + 60_000),
      errorCode: errorCode ?? null,
      errorMessage: errorCode ? '机密错误详情' : null,
      createdAt: at,
      finishedAt: status === 'PREPARED' ? null : new Date(at.getTime() + 1500),
    },
  });
}

describe('10 REQ-004 调用记录与指标', () => {
  it('只返回摘要字段（不含输入、输出、错误详情与用户身份）；按时间倒序分页；状态与时间筛选', async () => {
    const t0 = Date.now() - 10 * 60_000;
    const ok = await invoked('SUCCEEDED', new Date(t0));
    const failed = await invoked('FAILED', new Date(t0 + 60_000), 'AGENT_HTTP_ERROR');
    await invoked('PREPARED', new Date(t0 + 120_000)); // 未外发：不可见

    const page1 = await dev.agent.get('/api/v1/developer/invocations').query({ limit: 1 });
    expect(page1.status, JSON.stringify(page1.body)).toBe(200);
    expect(page1.body.items).toHaveLength(1);
    const item = page1.body.items[0] as Record<string, unknown>;
    expect(Object.keys(item).sort()).toEqual(
      [
        'agentId',
        'agentName',
        'attemptCount',
        'createdAt',
        'durationMs',
        'errorCode',
        'finishedAt',
        'id',
        'status',
        'version',
      ].sort(),
    );
    expect(item).toMatchObject({
      id: failed.id,
      agentId,
      agentName: '调用记录服务',
      version: 1,
      status: 'FAILED',
      errorCode: 'AGENT_HTTP_ERROR',
      durationMs: 1500,
    });
    const raw = JSON.stringify(page1.body);
    expect(raw).not.toContain('机密');
    expect(raw).not.toContain(user.userId);

    const page2 = await dev.agent
      .get('/api/v1/developer/invocations')
      .query({ limit: 1, cursor: page1.body.nextCursor as string });
    expect(page2.body.items.map((i: { id: string }) => i.id)).toEqual([ok.id]);
    expect(page2.body.nextCursor).toBeNull();

    // 重试成功的调用：此前尝试的错误码保留在调用上，但不显示（CR G2-08）
    await db().agentInvocation.update({
      where: { id: ok.id },
      data: { errorCode: 'AGENT_RATE_LIMITED' },
    });
    const succeeded = await dev.agent
      .get('/api/v1/developer/invocations')
      .query({ status: 'SUCCEEDED', agentId });
    expect(succeeded.body.items.map((i: { id: string }) => i.id)).toEqual([ok.id]);
    expect(succeeded.body.items[0].errorCode).toBeNull();
    const ranged = await dev.agent
      .get('/api/v1/developer/invocations')
      .query({ from: new Date(t0 + 30_000).toISOString() });
    expect(ranged.body.items.map((i: { id: string }) => i.id)).toEqual([failed.id]);
  });

  it('他人看不到：其他开发者列表为空，带上他人的 agentId 也为空；普通用户 403；参数不合法 400', async () => {
    await invoked('SUCCEEDED', new Date(Date.now() - 60_000));
    const other = await developer(app, `inv-other-${n}@example.com`);
    const all = await other.agent.get('/api/v1/developer/invocations');
    expect(all.status).toBe(200);
    expect(all.body).toEqual({ items: [], nextCursor: null, total: 0 });
    const targeted = await other.agent.get('/api/v1/developer/invocations').query({ agentId });
    expect(targeted.body.items).toEqual([]);
    expect((await user.agent.get('/api/v1/developer/invocations')).status).toBe(403);
    const plain = await withRoles(app, `inv-plain-${n}@example.com`, ['USER']);
    expect((await plain.agent.get('/api/v1/developer/invocations')).status).toBe(403);
    for (const query of [
      { cursor: 'not-a-cursor' },
      { status: 'DONE' },
      { limit: 0 },
      { agentId: 'x' },
      { from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' },
      { userId: 'x' },
    ])
      expect((await dev.agent.get('/api/v1/developer/invocations').query(query)).status).toBe(400);
  });

  it('监控页返回调用指标（实时汇总）与限定在查询范围内的小时窗口', async () => {
    const at = new Date(Date.now() - 5 * 60_000);
    await invoked('SUCCEEDED', at);
    await invoked('FAILED', at, 'AGENT_TIMEOUT');
    const res = await dev.agent.get(`/api/v1/developer/agents/${agentId}/metrics`);
    expect(res.status).toBe(200);
    expect(res.body.metrics).toMatchObject({
      total: 2,
      succeeded: 1,
      timedOut: 1,
      failed: 0,
      unknown: 0,
      cancelled: 0,
      inFlight: 0,
      successRate: { value: 0.5, sampleCount: 2, trusted: false },
      p50Ms: 1500,
    });
    // 小时窗口：完整小时读回算表、末尾不足一小时的部分实时计算；回算后各段合计与汇总一致
    await rollupMetrics(db());
    const after = await dev.agent.get(`/api/v1/developer/agents/${agentId}/metrics`);
    const hourly = after.body.hourly as { total: number; successRate: { sampleCount: number } }[];
    expect(hourly.reduce((n, h) => n + h.total, 0)).toBe(2);
    expect(hourly.reduce((n, h) => n + h.successRate.sampleCount, 0)).toBe(2);
  });

  it('接入 12：样本足够后市场卡片与详情展示成功率和 P50，匹配评分使用成功率；样本不足时不展示', async () => {
    const at = new Date(Date.now() - 5 * 60_000);
    for (let i = 0; i < 4; i += 1) await invoked('SUCCEEDED', at);
    await rollupMetrics(db());
    const card = async () =>
      ((await user.agent.get('/api/v1/agents')).body.items as Record<string, unknown>[]).find(
        (c) => c.id === agentId,
      )!;
    // 4 个样本：不可信，不展示数值，保留样本数（CR G2-10）
    expect(await card()).toMatchObject({
      successRate: { value: null, sampleCount: 4, trusted: false },
      p50Ms: null,
    });

    await invoked('FAILED', at, 'AGENT_HTTP_ERROR');
    await rollupMetrics(db());
    const trusted = { successRate: { value: 0.8, sampleCount: 5, trusted: true }, p50Ms: 1500 };
    expect(await card()).toMatchObject(trusted);
    expect((await user.agent.get(`/api/v1/agents/${agentId}`)).body).toMatchObject(trusted);

    const r = await app.get(MatchingService).match({
      requiredCapabilities: ['text.copywrite'],
      budgetCredits: 1000,
    });
    const [c] = r.byCapability[0]!.candidates;
    expect(c!.agentId).toBe(agentId);
    // 质量分 = (成功率 0.8 + 评分先验) / 2；评分（16）仍样本不足
    expect(c!.score.quality).toBeCloseTo((0.8 + MATCH_QUALITY_PRIOR) / 2, 4);
    expect(c!.insufficientSamples).toBe(true);
    // 推荐原因说明只有评分用了中性分（CR G2-10）
    expect(c!.reasons).toContain('评分样本不足，评分按中性分计算');
  });
});
