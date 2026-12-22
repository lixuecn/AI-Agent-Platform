import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatchRequest } from '@agent-studio/contracts';
import { pricing } from '@agent-studio/database';
import { MatchingService } from '../src/scheduler/matching/matching.service.js';
import { type Client, createTestApp, prismaOf, resetState } from './helpers.js';
import { insertPublished, minutesAgo } from './market-fixtures.js';
import { COMPLETE_DRAFT, developer, publishViaApi, seedCapabilities } from './registry-helpers.js';

let app: INestApplication;
let matching: MatchingService;
beforeAll(async () => {
  ({ app } = await createTestApp());
  matching = app.get(MatchingService);
});
afterAll(() => app.close());
let dev: Client;
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
  await pricing.ensureDefaultFeeRule(prismaOf(app));
  dev = await developer(app, `match-${Date.now()}@example.com`);
});
afterEach(() => vi.restoreAllMocks());

/** 同步文案服务；价格 100 → 含 10% 平台费合计 110。 */
const TEXT = {
  ...COMPLETE_DRAFT,
  name: '文案',
  category: 'writing',
  capabilityIds: ['text.copywrite'],
  executionMode: 'sync',
  timeoutSeconds: 60,
  statusUrlTemplate: undefined,
  priceCredits: 100,
};
const publish = (over: Record<string, unknown> = {}, owner: Client = dev) =>
  publishViaApi(app, owner, { ...TEXT, ...over });

const req = (over: Partial<MatchRequest> = {}): MatchRequest => ({
  requiredCapabilities: ['text.copywrite'],
  budgetCredits: 1000,
  ...over,
});
const candidatesOf = async (r: MatchRequest, cap = 'text.copywrite') =>
  (await matching.match(r)).byCapability.find((c) => c.capabilityId === cap)!.candidates;

async function occupy(agentId: string, n: number, at = new Date()) {
  for (let i = 0; i < n; i += 1)
    await prismaOf(app).serviceLease.create({
      data: {
        invocationId: randomUUID(),
        agentId,
        fencingToken: BigInt(Date.now() * 10 + i),
        expiresAt: new Date(Date.now() + 60_000),
        acquiredAt: at,
      },
    });
}

describe('12 REQ-003 规则匹配', () => {
  it('超预算、离线、他人私有、Schema 不兼容、模式不符、数据声明超范围的服务不出现，并给出过滤统计', async () => {
    const good = await publish({ name: '合格' });
    const expensive = await publish({ priceCredits: 950 }); // 合计 1045 > 1000
    const offline = await publish();
    const a = await prismaOf(app).agent.findUniqueOrThrow({ where: { id: offline } });
    await prismaOf(app).agentHealthState.create({
      data: { agentId: offline, status: 'OFFLINE', agentVersionId: a.currentVersionId },
    });
    const other = await developer(app, `other-${Date.now()}@example.com`);
    const priv = await publish({ visibility: 'private' }, other);
    const strict = await publish({
      inputSchema: {
        type: 'object',
        required: ['topic'],
        properties: { topic: { type: 'string' } },
        additionalProperties: false,
      },
    });
    const asyncOne = await publish({
      executionMode: 'async',
      timeoutSeconds: 300,
      statusUrlTemplate: COMPLETE_DRAFT.statusUrlTemplate,
    });
    const retains = await publish({ dataPolicy: 'retain-for-improvement' });
    const paused = await publish();
    await dev.post(`/api/v1/developer/agents/${paused}/pause`);

    const r = await matching.match(
      req({
        input: { prompt: '写一段文案' },
        executionMode: 'sync',
        dataScope: 'retain-logs-30d',
      }),
    );
    const ids = r.byCapability[0]!.candidates.map((c) => c.agentId);
    expect(ids).toEqual([good]);
    for (const x of [expensive, offline, priv, strict, asyncOne, retains, paused])
      expect(ids).not.toContain(x);
    // 暂停的不在候选池；他人私有不进入候选池（不暴露存在）
    expect(r.filtered).toEqual({
      OVER_BUDGET: 1,
      OFFLINE: 1,
      INPUT_INCOMPATIBLE: 1,
      MODE_MISMATCH: 1,
      DATA_POLICY: 1,
    });
    expect(r.feeRuleVersion).toBe(1);
    expect(r.complete).toBe(true);
    const c = r.byCapability[0]!.candidates[0]!;
    expect(c).toMatchObject({
      name: '合格',
      version: 1,
      price: { serviceCredits: 100, platformFee: 10, total: 110 },
      queued: false,
      insufficientSamples: true,
      score: { skill: 1, quality: 0.5, price: 0.89, load: 1, total: 82.8 },
    });
    expect(c.reasons).toContain('质量样本不足，按中性分计算');
    // 私有服务的所有者可以匹配到自己的服务
    const own = await candidatesOf(req({ viewerId: other.userId }));
    expect(own.map((x) => x.agentId)).toContain(priv);
  });

  it('预算恰好等于含平台费的合计时通过；免费服务在 0 预算下通过', async () => {
    const p = await publish({ priceCredits: 100 });
    const free = await publish({ priceMode: 'free', priceCredits: undefined });
    expect((await candidatesOf(req({ budgetCredits: 110 }))).map((c) => c.agentId)).toEqual(
      expect.arrayContaining([p, free]),
    );
    const r = await matching.match(req({ budgetCredits: 109 }));
    expect(r.byCapability[0]!.candidates.map((c) => c.agentId)).toEqual([free]);
    expect(r.filtered).toEqual({ OVER_BUDGET: 1 });
    expect((await candidatesOf(req({ budgetCredits: 0 }))).map((c) => c.agentId)).toEqual([free]);
  });

  it('满载不过滤，标记 queued 且负载分为 0；同分按距上次分配更久者优先，再按 agentId；两次结果一致', async () => {
    const ids = [await publish(), await publish(), await publish(), await publish()];
    const [full, recent, old, never] = ids as [string, string, string, string];
    await occupy(full, 5); // maxConcurrency 5
    // recent/old 只有已释放的历史租约：负载相同，按上次分配时间区分
    await occupy(recent, 1, new Date(Date.now() - 1_000));
    await occupy(old, 1, new Date(Date.now() - 60_000));
    await prismaOf(app).serviceLease.updateMany({
      where: { agentId: { in: [recent, old] } },
      data: { status: 'RELEASED', releasedAt: new Date() },
    });
    const first = await candidatesOf(req());
    expect(first.map((c) => c.agentId)).toEqual([never, old, recent, full]);
    const f = first.find((c) => c.agentId === full)!;
    expect(f.queued).toBe(true);
    expect(f.score.load).toBe(0);
    expect(f.reasons.some((x) => x.includes('需排队'))).toBe(true);
    expect(await matching.match(req())).toEqual(await matching.match(req()));
  });

  it('多个能力：每个能力各自候选、最多 5 个；只覆盖部分能力的服务技能分按比例', async () => {
    const both = await publish({ capabilityIds: ['text.copywrite', 'text.review'] });
    for (let i = 0; i < 5; i += 1) await publish();
    const r = await matching.match(
      req({ requiredCapabilities: ['text.copywrite', 'text.review'] }),
    );
    const copy = r.byCapability.find((c) => c.capabilityId === 'text.copywrite')!.candidates;
    const sum = r.byCapability.find((c) => c.capabilityId === 'text.review')!.candidates;
    expect(copy).toHaveLength(5);
    expect(copy[0]!.agentId).toBe(both);
    expect(copy[0]!.score.skill).toBe(1);
    expect(copy[1]!.score.skill).toBe(0.5);
    expect(sum.map((c) => c.agentId)).toEqual([both]);
  });

  it('无候选时返回空列表与过滤统计，不虚构候选；参数不合法拒绝', async () => {
    await publish({ priceCredits: 500 });
    const r = await matching.match(req({ budgetCredits: 10 }));
    expect(r.byCapability).toEqual([
      { capabilityId: 'text.copywrite', candidates: [], total: 0, serviceRange: null },
    ]);
    expect(r.filtered).toEqual({ OVER_BUDGET: 1 });
    expect(
      (await matching.match(req({ requiredCapabilities: ['image.generate'] }))).filtered,
    ).toEqual({});
    await expect(matching.match(req({ requiredCapabilities: [] }))).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(matching.match(req({ budgetCredits: -1 }))).rejects.toBeTruthy();
  });
});

describe('12 CR 候选池分批扫描', () => {
  it('超过一批（200）的较新服务全部超预算时，最旧的合格服务仍被找到；结果完整、统计完整', async () => {
    const base = Date.now();
    await insertPublished(prismaOf(app), dev.userId, 205, {
      credits: 900,
      publishedAt: minutesAgo(base),
    });
    const [old] = await insertPublished(prismaOf(app), dev.userId, 1, {
      credits: 10,
      publishedAt: () => new Date(base - 1000 * 60_000),
    });
    const r = await matching.match(req({ budgetCredits: 500, input: { prompt: 'x' } }));
    expect(r.byCapability[0]!.candidates.map((c) => c.agentId)).toEqual([old]);
    expect(r.filtered).toEqual({ OVER_BUDGET: 205 });
    expect(r.complete).toBe(true);
  }, 120_000);

  it('前 N 名跨批次保持全局排序：与候选在第几批无关', async () => {
    const base = Date.now();
    // 210 个合格服务：最旧的 3 个最便宜（价格优势最高），应排在最前
    const pricey = await insertPublished(prismaOf(app), dev.userId, 207, {
      credits: 100,
      publishedAt: minutesAgo(base),
    });
    const cheap = await insertPublished(prismaOf(app), dev.userId, 3, {
      credits: 0,
      publishedAt: (i) => new Date(base - (1000 + i) * 60_000),
    });
    const c = await candidatesOf(req({ budgetCredits: 1000 }));
    expect(c).toHaveLength(5);
    expect(c.slice(0, 3).map((x) => x.agentId)).toEqual([...cheap].sort());
    // 其余按 agentId 升序（同分、从未分配）
    expect(c.slice(3).map((x) => x.agentId)).toEqual([...pricey].sort().slice(0, 2));
  }, 120_000);
});
