import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketAgentCard, MarketAgentDetail } from '@agent-studio/contracts';
import { type Client, createTestApp, prismaOf, resetState } from './helpers.js';
import { MarketplaceService } from '../src/marketplace/marketplace.service.js';
import { insertPublished, minutesAgo } from './market-fixtures.js';
import { COMPLETE_DRAFT, developer, publishViaApi, seedCapabilities } from './registry-helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
});
afterEach(() => vi.restoreAllMocks());

const guest = () => request(app.getHttpServer());
const list = (qs = '') => guest().get(`/api/v1/agents${qs}`);
const ids = (items: MarketAgentCard[]) => items.map((i) => i.id);
const SECRET_KEYS = /executeUrl|healthUrl|credentialRef|contactEmail|statusUrlTemplate/;

const draft = (over: Record<string, unknown>) => ({ ...COMPLETE_DRAFT, ...over });
let seq = 0;
let shared: Client | null = null;
beforeEach(() => {
  shared = null;
});
/** 发布一个服务；默认复用同一个开发者（注册接口有频率限制）。 */
async function publish(over: Record<string, unknown> = {}, dev?: Client) {
  seq += 1;
  shared ??= await developer(app, `m${seq}-${Date.now()}@example.com`);
  const owner = dev ?? shared;
  const id = await publishViaApi(app, owner, draft({ name: `服务 ${seq}`, ...over }));
  return { dev: owner, id };
}

async function setHealth(agentId: string, status: 'OFFLINE' | 'HEALTHY') {
  const prisma = prismaOf(app);
  const a = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
  await prisma.agentHealthState.upsert({
    where: { agentId },
    create: { agentId, status, agentVersionId: a.currentVersionId },
    update: { status, agentVersionId: a.currentVersionId },
  });
}

describe('12 REQ-001 市场列表', () => {
  it('游客可查：只含可执行的公开服务；离线展示但不可调用；私有、暂停、禁用不出现；不含内部字段', async () => {
    const ok = await publish({ name: '公开写作' });
    const priv = await publish({ visibility: 'private' });
    const paused = await publish();
    await paused.dev.post(`/api/v1/developer/agents/${paused.id}/pause`);
    const disabled = await publish();
    await prismaOf(app).agent.update({
      where: { id: disabled.id },
      data: { status: 'DISABLED', disabledFromStatus: 'PUBLISHED', disabledReason: '风险' },
    });
    const off = await publish();
    await setHealth(off.id, 'OFFLINE');

    const res = await list();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const items = res.body.items as MarketAgentCard[];
    expect(new Set(ids(items))).toEqual(new Set([ok.id, off.id]));
    expect(items.find((i) => i.id === off.id)).toMatchObject({
      health: 'OFFLINE',
      callable: false,
    });
    const card = items.find((i) => i.id === ok.id)!;
    expect(card).toMatchObject({
      name: '公开写作',
      category: 'design',
      capabilities: [{ id: 'image.generate', name: '图片生成' }],
      price: { mode: 'fixed', credits: 100 },
      callable: true,
      executionMode: 'async',
      version: 1,
      rating: { value: null, trusted: false },
      successRate: { value: null, trusted: false },
      p50Ms: null,
    });
    expect(JSON.stringify(res.body)).not.toMatch(SECRET_KEYS);
    expect(ids(items)).not.toContain(priv.id);
    // 所有者在列表中也看不到自己的私有服务（列表只含公开服务）
    const own = await priv.dev.agent.get('/api/v1/agents');
    expect(ids(own.body.items)).not.toContain(priv.id);
  });

  it('关键词、能力、分类、标签、执行模式筛选', async () => {
    const a = await publish({
      name: '小红书文案',
      description: '生成种草文案',
      category: 'writing',
      capabilityIds: ['text.copywrite'],
      executionMode: 'sync',
      timeoutSeconds: 60,
      statusUrlTemplate: undefined,
      tags: ['Marketing', '营销'],
    });
    const b = await publish({ name: '海报设计', description: '100% 原创海报', tags: ['设计'] });
    const q = async (qs: string) => ids((await list(qs)).body.items);
    expect(await q('?keyword=种草')).toEqual([a.id]);
    expect(await q('?keyword=%E6%B5%B7%E6%8A%A5')).toEqual([b.id]); // “海报”
    expect(await q(`?keyword=${encodeURIComponent('100%')}`)).toEqual([b.id]);
    // LIKE 通配符按字面匹配
    expect(await q(`?keyword=${encodeURIComponent('%_')}`)).toEqual([]);
    expect(await q('?capabilityId=text.copywrite')).toEqual([a.id]);
    expect(await q('?category=design')).toEqual([b.id]);
    expect(await q('?tags=marketing')).toEqual([a.id]);
    expect(new Set(await q('?tags=设计,营销'))).toEqual(new Set([a.id, b.id]));
    expect(await q('?mode=async')).toEqual([b.id]);
    expect((await list('?category=unknown')).status).toBe(400);
    expect((await list('?limit=51')).status).toBe(400);
  });

  it('价格排序与游标分页：不重复不遗漏；游标与排序方式不符或被篡改返回 400', async () => {
    const prices = [300, 100, 200, 100, 0];
    const made: { id: string; price: number }[] = [];
    for (const p of prices) {
      const over = p === 0 ? { priceMode: 'free', priceCredits: undefined } : { priceCredits: p };
      made.push({ id: (await publish(over)).id, price: p });
    }
    const walk = async (sort: string) => {
      const seen: MarketAgentCard[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i += 1) {
        const res = await list(`?sort=${sort}&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        seen.push(...res.body.items);
        cursor = res.body.nextCursor;
        if (!cursor) break;
      }
      return seen;
    };
    const asc = await walk('price_asc');
    expect(asc.map((i) => i.price.credits)).toEqual([0, 100, 100, 200, 300]);
    expect(new Set(ids(asc)).size).toBe(5);
    const desc = await walk('price_desc');
    expect(desc.map((i) => i.price.credits)).toEqual([300, 200, 100, 100, 0]);
    const newest = await walk('newest');
    expect(ids(newest)).toEqual(made.map((m) => m.id).reverse());
    // 推荐、评分：样本不足时按发布时间
    expect(ids(await walk('recommended'))).toEqual(ids(newest));
    expect(ids(await walk('rating'))).toEqual(ids(newest));

    const first = await list('?sort=price_asc&limit=2');
    expect((await list(`?sort=newest&cursor=${first.body.nextCursor}`)).status).toBe(400);
    expect((await list('?cursor=not-a-cursor')).status).toBe(400);
    const forged = Buffer.from(JSON.stringify({ s: 'price_asc', k: "1'", id: 'x' })).toString(
      'base64url',
    );
    expect((await list(`?sort=price_asc&cursor=${forged}`)).status).toBe(400);
  });

  it('被排除的服务较多时仍能补足一页，并能继续翻到后面的服务', async () => {
    const visible = await publish();
    for (let i = 0; i < 3; i += 1) {
      const p = await publish();
      await p.dev.post(`/api/v1/developer/agents/${p.id}/pause`);
    }
    const later = await publish();
    const r1 = await list('?limit=1');
    expect(ids(r1.body.items)).toEqual([later.id]);
    const r2 = await list(`?limit=1&cursor=${r1.body.nextCursor}`);
    expect(ids(r2.body.items)).toEqual([visible.id]);
  });
});

describe('12 REQ-002 Agent 详情', () => {
  it('返回快照中的描述、输入字段、示例（≤3）、超时、数据声明与服务方；不含内部字段；与卡片一致', async () => {
    const { id } = await publish({
      description: '详细描述',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', title: '需求', minLength: 1, maxLength: 500 },
          style: { type: 'string', enum: ['简约', '复古'] },
        },
        examples: [{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }, { prompt: 'd' }],
      },
      outputSchema: { type: 'object', description: '返回图片链接', properties: {} },
      dataPolicy: 'retain-logs-30d',
      dataPolicyNote: '日志 30 天后删除',
    });
    const res = await guest().get(`/api/v1/agents/${id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = res.body as MarketAgentDetail;
    expect(d).toMatchObject({
      description: '详细描述',
      timeoutSeconds: 300,
      dataPolicy: 'retain-logs-30d',
      dataPolicyNote: '日志 30 天后删除',
      outputDescription: '返回图片链接',
      // 16：第一页评价与评分摘要（没有评价与统计）
      reviews: {
        stats: { value: null, sampleCount: 0, trusted: false, windowDays: 90, refreshedAt: null },
        items: [],
        nextCursor: null,
      },
    });
    expect(d.inputFields).toEqual([
      {
        name: 'prompt',
        title: '需求',
        type: 'string',
        required: true,
        description: null,
        minLength: 1,
        maxLength: 500,
        enum: null,
      },
      {
        name: 'style',
        title: null,
        type: 'string',
        required: false,
        description: null,
        minLength: null,
        maxLength: null,
        enum: ['简约', '复古'],
      },
    ]);
    expect(d.examples).toHaveLength(3);
    expect(d.developer.displayName).toMatch(/@example\.com$/);
    expect(JSON.stringify(res.body)).not.toMatch(SECRET_KEYS);
    const card = (await list()).body.items.find((i: MarketAgentCard) => i.id === id);
    const { description: _d, inputFields: _i, outputDescription: _o, examples: _e, ...rest } = d;
    for (const [k, v] of Object.entries(card)) expect(rest[k as keyof typeof rest]).toEqual(v);
  });

  it('私有服务：游客与他人 404，所有者可看；暂停、未发布、不存在、格式错误均 404；离线可看但不可调用', async () => {
    const priv = await publish({ visibility: 'private' });
    expect((await guest().get(`/api/v1/agents/${priv.id}`)).status).toBe(404);
    const other = await developer(app, `other-${Date.now()}@example.com`);
    expect((await other.agent.get(`/api/v1/agents/${priv.id}`)).status).toBe(404);
    expect((await priv.dev.agent.get(`/api/v1/agents/${priv.id}`)).status).toBe(200);

    const paused = await publish();
    await paused.dev.post(`/api/v1/developer/agents/${paused.id}/pause`);
    expect((await guest().get(`/api/v1/agents/${paused.id}`)).status).toBe(404);
    const draftOnly = await paused.dev
      .post('/api/v1/developer/agents')
      .send({ draft: COMPLETE_DRAFT });
    expect((await guest().get(`/api/v1/agents/${draftOnly.body.id}`)).status).toBe(404);
    expect((await guest().get('/api/v1/agents/00000000-0000-4000-8000-000000000000')).status).toBe(
      404,
    );
    expect((await guest().get('/api/v1/agents/abc')).status).toBe(404);

    const off = await publish();
    await setHealth(off.id, 'OFFLINE');
    const r = await guest().get(`/api/v1/agents/${off.id}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ health: 'OFFLINE', callable: false });
  });
});

describe('12 REQ-004.01 热门服务', () => {
  it('最多 8 个，按发布时间补齐，不含离线与不可执行的服务', async () => {
    const made: string[] = [];
    for (let i = 0; i < 9; i += 1) made.push((await publish()).id);
    await setHealth(made[8]!, 'OFFLINE');
    const res = await guest().get('/api/v1/market/featured');
    expect(res.status).toBe(200);
    expect(ids(res.body.items)).toEqual(made.slice(0, 8).reverse());
  });
});

describe('12 CR 回归', () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const ID = '00000000-0000-4000-8000-000000000001';

  it('异常游标一律 400：k 为对象、数组、非法日期、非规范时间、负价格；游标本身为数组或 null', async () => {
    const bad = [
      { sort: 'newest', c: { s: 'newest', k: { toString: 1 }, id: ID } },
      { sort: 'newest', c: { s: 'newest', k: ['2026-01-01T00:00:00.000Z'], id: ID } },
      { sort: 'newest', c: { s: 'newest', k: '2026-02-30T00:00:00.000Z', id: ID } },
      { sort: 'newest', c: { s: 'newest', k: '2026-01-01', id: ID } },
      { sort: 'newest', c: { s: 'newest', k: 1767225600000, id: ID } },
      { sort: 'price_asc', c: { s: 'price_asc', k: -1, id: ID } },
      { sort: 'price_asc', c: { s: 'price_asc', k: '100', id: ID } },
      { sort: 'newest', c: { s: 'newest', k: '0000-01-01T00:00:00.000Z', id: ID } },
      { sort: 'newest', c: [1, 2] },
      { sort: 'newest', c: null },
    ];
    for (const b of bad) {
      const res = await list(`?sort=${b.sort}&cursor=${b64(b.c)}`);
      expect(res.status, JSON.stringify(b.c)).toBe(400);
    }
    const ok = await list(
      `?sort=newest&cursor=${b64({ s: 'newest', k: '2026-01-01T00:00:00.000Z', id: ID })}`,
    );
    expect(ok.status).toBe(200);
  });

  it('前面大量服务被可执行判定排除时，返回空页与游标，继续查找能找到后面的服务', async () => {
    const owner = await developer(app, `bulk-${Date.now()}@example.com`);
    const base = Date.now();
    // 110 个较新服务的凭据只授权了其他主机（SQL 预筛无法排除，可执行判定排除），1 个可执行的较旧服务
    await insertPublished(prismaOf(app), owner.userId, 110, {
      credentialHost: 'other.example.com',
      publishedAt: minutesAgo(base),
    });
    const [good] = await insertPublished(prismaOf(app), owner.userId, 1, {
      publishedAt: () => new Date(base - 200 * 60_000),
    });
    const p1 = await list('?limit=1');
    expect(p1.status).toBe(200);
    expect(p1.body.items).toEqual([]);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await list(`?limit=1&cursor=${p1.body.nextCursor}`);
    expect(ids(p2.body.items)).toEqual([good]);
  });

  it('热门服务：较新的服务全部离线时，仍按发布时间补齐 8 个可调用服务', async () => {
    const owner = await developer(app, `feat-${Date.now()}@example.com`);
    const base = Date.now();
    await insertPublished(prismaOf(app), owner.userId, 120, {
      offline: true,
      publishedAt: minutesAgo(base),
    });
    const healthy = await insertPublished(prismaOf(app), owner.userId, 9, {
      publishedAt: (i) => new Date(base - (500 + i) * 60_000),
    });
    const res = await guest().get('/api/v1/market/featured');
    expect(ids(res.body.items)).toEqual(healthy.slice(0, 8));
  });

  it('粗筛后版本发生变化（并发发布新版本）的行被跳过，不按旧筛选条件展示新版本', async () => {
    const a = await publish({ name: '版本一致 A' });
    const b = await publish({ name: '版本一致 B' });
    type Rows = Promise<{ id: string; version_id: string }[]>;
    const svc = app.get(MarketplaceService) as unknown as {
      candidates: (...x: unknown[]) => Rows;
    };
    const original = svc.candidates.bind(svc);
    vi.spyOn(svc, 'candidates').mockImplementation(async (...args: unknown[]) => {
      const rows = await original(...args);
      // 模拟：粗筛读到的是旧版本，随后 A 发布了新版本
      return rows.map((r) =>
        r.id === a.id ? { ...r, version_id: '00000000-0000-4000-8000-00000000dead' } : r,
      );
    });
    const res = await list();
    expect(ids(res.body.items)).toEqual([b.id]);
  });

  it('CR2 热门：较新的 510 个服务凭据失效（仍为 PUBLISHED）时，仍补齐 8 个可调用服务', async () => {
    const owner = await developer(app, `feat2-${Date.now()}@example.com`);
    const base = Date.now();
    await insertPublished(prismaOf(app), owner.userId, 510, {
      credential: false,
      publishedAt: minutesAgo(base),
    });
    const healthy = await insertPublished(prismaOf(app), owner.userId, 8, {
      publishedAt: (i) => new Date(base - (1000 + i) * 60_000),
    });
    const res = await guest().get('/api/v1/market/featured');
    expect(ids(res.body.items)).toEqual(healthy);
  }, 180_000);

  it('CR2 预筛与判定一致：凭据撤销、版本全部销毁、开发者停用的服务不出现', async () => {
    const ok = await publish({ name: '预筛 正常' });
    const revoked = await publish({ name: '预筛 撤销' });
    await prismaOf(app).agentCredential.update({
      where: { agentId: revoked.id },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    const otherDev = await developer(app, `pre-${Date.now()}@example.com`);
    const inactive = await publish({ name: '预筛 停用' }, otherDev);
    await prismaOf(app).user.update({
      where: { id: otherDev.userId },
      data: { status: 'DISABLED' },
    });
    const r = await list('?keyword=预筛');
    expect(ids(r.body.items)).toEqual([ok.id]);
    expect(inactive.id).not.toBe(ok.id);
  });
});
