import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, resetDatabase } from '@agent-studio/database';
import {
  createBuiltinRegistry,
  defineTool,
  InMemoryPlatformQuery,
  MockImageProvider,
  syncBuiltinTools,
  syncToolsToDb,
} from '../src';
import { z } from 'zod';
import { tmpStorage } from './fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
beforeEach(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

const registry = () =>
  createBuiltinRegistry({
    storage: tmpStorage(),
    imageProvider: new MockImageProvider(),
    platformQuery: new InMemoryPlatformQuery(),
  });

describe('04 REQ-001.02 同步到数据库', () => {
  it('同步两次记录数不变，JSON Schema 已写入', async () => {
    await syncToolsToDb(prisma, registry());
    await syncToolsToDb(prisma, registry());
    const rows = await prisma.tool.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r) => r.id)).toEqual(['file.generate', 'image.generate', 'platform.query']);
    expect(rows.every((r) => r.enabled)).toBe(true);
    expect(rows[0]!.inputSchema).toMatchObject({ type: 'object' });
  });

  it('手动禁用后再次同步仍为禁用，元数据会更新', async () => {
    await syncToolsToDb(prisma, registry());
    await prisma.tool.update({
      where: { id_version: { id: 'image.generate', version: 1 } },
      data: { enabled: false, name: '旧名称' },
    });
    await syncToolsToDb(prisma, registry());
    const row = await prisma.tool.findUniqueOrThrow({
      where: { id_version: { id: 'image.generate', version: 1 } },
    });
    expect(row).toMatchObject({ enabled: false, name: '生成图片' });
  });

  it('HIGH 风险工具首次同步默认禁用', async () => {
    const r = registry().register(
      defineTool({
        id: 'email.send',
        version: 1,
        name: '发送邮件',
        description: '高风险示例',
        riskLevel: 'HIGH',
        timeoutMs: 1000,
        hasSideEffects: true,
        input: z.object({}),
        output: z.object({}),
        usage: () => ({ kind: 'TOOL', provider: 'builtin', model: 'email.send' }),
        execute: async () => ({ output: {} }),
      }),
    );
    await syncToolsToDb(prisma, r);
    expect(
      (
        await prisma.tool.findUniqueOrThrow({
          where: { id_version: { id: 'email.send', version: 1 } },
        })
      ).enabled,
    ).toBe(false);
  });
});

describe('04 DES-001 种子侧同步（P2-05）', () => {
  it('syncBuiltinTools 独立连接数据库写入内置定义，重复执行幂等且不覆盖 enabled', async () => {
    expect(await syncBuiltinTools(process.env.DATABASE_URL_TEST!)).toBe(3);
    await prisma.tool.update({
      where: { id_version: { id: 'file.generate', version: 1 } },
      data: { enabled: false },
    });
    expect(await syncBuiltinTools(process.env.DATABASE_URL_TEST!)).toBe(3);
    const rows = await prisma.tool.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r) => [r.id, r.enabled])).toEqual([
      ['file.generate', false],
      ['image.generate', true],
      ['platform.query', true],
    ]);
  });
});
