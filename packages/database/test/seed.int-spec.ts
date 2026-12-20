import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { resetDatabase } from '../src/test-utils/reset';
import { seed } from '../prisma/seed';
import { createPriceVersion, withPriceVersionLock } from '../src/repositories/usage';

const url = process.env.DATABASE_URL_TEST!;
const prisma = createPrismaClient(url);

beforeAll(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

describe('seed', () => {
  it('价格发布持锁期间种子等待，提交后看到计划版本并跳过补齐（04 重开 #4）', async () => {
    await resetDatabase(prisma);
    // 当前版本缺少内置条目：没有锁时种子会读到旧状态并新建补齐版本
    await createPriceVersion(prisma, { models: {}, images: {}, tools: { 'file.generate': 1 } });
    let releaseAdmin!: () => void;
    const adminMayCommit = new Promise<void>((r) => (releaseAdmin = r));
    let locked!: () => void;
    const adminLocked = new Promise<void>((r) => (locked = r));
    const admin = withPriceVersionLock(prisma, async (tx) => {
      locked();
      await adminMayCommit;
      return createPriceVersion(
        tx,
        { models: {}, images: {}, tools: { 'file.generate': 5 } },
        new Date(Date.now() + 30 * 86_400_000),
      );
    });
    await adminLocked;
    let seedDone = false;
    const seeding = seed(url).then(() => (seedDone = true));
    await new Promise((r) => setTimeout(r, 500));
    expect(seedDone).toBe(false); // 种子被价格版本锁阻塞
    releaseAdmin();
    const scheduled = await admin;
    await seeding;
    const versions = await prisma.priceVersion.findMany({ orderBy: { version: 'asc' } });
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    expect(versions[1]!.id).toBe(scheduled.id);
  });

  it('存在未来生效的价格版本时不补齐，避免计划价格提前生效（04 CR P2-04）', async () => {
    await resetDatabase(prisma);
    await createPriceVersion(prisma, { models: {}, images: {}, tools: { 'file.generate': 1 } });
    await createPriceVersion(
      prisma,
      { models: {}, images: {}, tools: { 'file.generate': 5 } },
      new Date(Date.now() + 30 * 86_400_000),
    );
    await seed(url);
    expect(await prisma.priceVersion.count()).toBe(2);
  });

  it('价格：重复执行不新增版本；只补缺失的内置条目，不覆盖已有单价（04 CR）', async () => {
    await resetDatabase(prisma);
    await seed(url);
    await seed(url);
    expect(await prisma.priceVersion.count()).toBe(1);

    // 管理员调整过价格（且缺少某个内置条目）
    await createPriceVersion(prisma, {
      models: {
        'mock/mock-model': { inputPer1k: 9, outputPer1k: 9 },
        'custom/x': { inputPer1k: 1, outputPer1k: 1 },
      },
      images: {},
      tools: { 'file.generate': 5 },
    });
    await seed(url);
    const latest = await prisma.priceVersion.findFirstOrThrow({ orderBy: { version: 'desc' } });
    expect(latest.version).toBe(3);
    const items = latest.items as {
      models: Record<string, unknown>;
      tools: Record<string, number>;
      images: Record<string, number>;
    };
    expect(items.models['mock/mock-model']).toEqual({ inputPer1k: 9, outputPer1k: 9 });
    expect(items.models['custom/x']).toBeDefined();
    expect(items.tools['file.generate']).toBe(5);
    expect(items.tools['platform.query']).toBe(0);
    expect(items.images['mock/mock-image']).toBe(10);
    await seed(url);
    expect(await prisma.priceVersion.count()).toBe(3);
  });

  it('is idempotent', async () => {
    await seed(url);
    const first = await prisma.meta.count();
    await seed(url);
    expect(await prisma.meta.count()).toBe(first);
    expect(first).toBeGreaterThan(0);
  });
});
