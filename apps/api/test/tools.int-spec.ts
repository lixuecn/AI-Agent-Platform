import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { usage } from '@agent-studio/database';
import { ToolsService } from '../src/tools/tools.service.js';
import { createTestApp, prismaOf, registerUser, resetState } from './helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  usage.clearPriceCache();
  await app.get(ToolsService).onModuleInit(); // 清库后重新同步
});

const PRICES = {
  models: {},
  images: { 'mock/mock-image': 10 },
  tools: { 'file.generate': 1, 'platform.query': 0 },
};

describe('04 REQ-001.03 GET /tools', () => {
  it('需要登录', async () => {
    expect((await request(app.getHttpServer()).get('/api/v1/tools')).status).toBe(401);
  });

  it('返回已启用工具与参考积分，不含内部字段', async () => {
    await usage.createPriceVersion(prismaOf(app), PRICES);
    const c = await registerUser(app, 'a@example.com');
    const res = await c.agent.get('/api/v1/tools');
    expect(res.status).toBe(200);
    expect(res.body.map((t: { id: string }) => t.id)).toEqual([
      'file.generate',
      'image.generate',
      'platform.query',
    ]);
    const image = res.body.find((t: { id: string }) => t.id === 'image.generate');
    expect(image).toMatchObject({
      version: 1,
      name: '生成图片',
      riskLevel: 'MEDIUM',
      referenceCredits: 10,
      inputSchema: { type: 'object' },
    });
    expect(Object.keys(image).sort()).toEqual([
      'description',
      'id',
      'inputSchema',
      'name',
      'referenceCredits',
      'riskLevel',
      'version',
    ]);
    expect(res.body.find((t: { id: string }) => t.id === 'platform.query').referenceCredits).toBe(
      0,
    );
  });

  it('禁用工具不出现在列表中；重启同步后仍为禁用', async () => {
    const c = await registerUser(app, 'b@example.com');
    await prismaOf(app).tool.update({
      where: { id_version: { id: 'image.generate', version: 1 } },
      data: { enabled: false },
    });
    await app.get(ToolsService).onModuleInit();
    const ids = (await c.agent.get('/api/v1/tools')).body.map((t: { id: string }) => t.id);
    expect(ids).toEqual(['file.generate', 'platform.query']);
  });

  it('只列出注册中心当前版本：历史版本或已移除工具即使启用也不返回（CR P2-06）', async () => {
    const prisma = prismaOf(app);
    const c = await registerUser(app, 'v@example.com');
    const base = {
      name: '旧版',
      description: 'x',
      inputSchema: {},
      outputSchema: {},
      riskLevel: 'LOW' as const,
      timeoutMs: 1000,
      hasSideEffects: false,
      enabled: true,
    };
    // image.generate 当前是 v1：造一个已启用的 v2（注册中心没有）和一个已移除的工具
    await prisma.tool.create({ data: { ...base, id: 'image.generate', version: 2 } });
    await prisma.tool.create({ data: { ...base, id: 'legacy.tool', version: 1 } });
    const body = (await c.agent.get('/api/v1/tools')).body as { id: string; version: number }[];
    expect(body.map((t) => `${t.id}@${t.version}`)).toEqual([
      'file.generate@1',
      'image.generate@1',
      'platform.query@1',
    ]);
  });

  it('未配置价格时参考积分为 null', async () => {
    const c = await registerUser(app, 'c@example.com');
    const res = await c.agent.get('/api/v1/tools');
    expect(res.body.every((t: { referenceCredits: unknown }) => t.referenceCredits === null)).toBe(
      true,
    );
  });
});

describe('04 图片供应商配置校验', () => {
  it('openai-compatible 缺少配置时启动失败', async () => {
    await expect(createTestApp({ IMAGE_PROVIDER: 'openai-compatible' })).rejects.toThrow(
      /IMAGE_API_BASE_URL|IMAGE_API_KEY|IMAGE_MODEL/,
    );
  });
});
