import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { CreditsError } from '../src/errors';
import { resetDatabase } from '../src/test-utils/reset';
import * as credits from '../src/repositories/credits';
import * as usage from '../src/repositories/usage';
import { makeUser } from './credits-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
const PRICES = {
  models: { 'mock/m': { inputPer1k: 1, outputPer1k: 2 } },
  images: {},
  tools: { web_search: 3 },
};

beforeEach(async () => {
  await resetDatabase(prisma);
  usage.clearPriceCache();
});
afterAll(() => prisma.$disconnect());

describe('REQ-004 用量计量与预算', () => {
  it('没有价格版本时拒绝计量', async () => {
    const userId = await makeUser(prisma);
    await expect(
      usage.recordUsage(prisma, {
        userId,
        kind: 'LLM',
        provider: 'mock',
        model: 'm',
        idempotencyKey: 'k',
      }),
    ).rejects.toMatchObject({ code: 'PRICE_NOT_CONFIGURED' });
  });

  it('按生效价格计算并向上取整；同一幂等键只记录一次', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    const userId = await makeUser(prisma);
    const input = {
      userId,
      kind: 'LLM' as const,
      provider: 'mock',
      model: 'm',
      inputTokens: 1500,
      outputTokens: 250,
      idempotencyKey: 'call-1',
    };
    const a = await usage.recordUsage(prisma, input);
    const b = await usage.recordUsage(prisma, input);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(a.record).toMatchObject({ credits: 2, priceVersion: 1, units: 0 }); // 1.5 + 0.5 = 2
    expect(await prisma.usageRecord.count()).toBe(1);
  });

  it('并发重复写入同一幂等键只留一条', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    const userId = await makeUser(prisma);
    const input = {
      userId,
      kind: 'TOOL' as const,
      provider: 'builtin',
      model: 'web_search',
      idempotencyKey: 'tool-1',
    };
    await Promise.all(Array.from({ length: 5 }, () => usage.recordUsage(prisma, input)));
    expect(await prisma.usageRecord.count()).toBe(1);
  });

  it('未配置单价的模型或工具不可用', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    const userId = await makeUser(prisma);
    const err = await usage
      .recordUsage(prisma, {
        userId,
        kind: 'LLM',
        provider: 'mock',
        model: 'unknown',
        idempotencyKey: 'x',
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CreditsError);
    expect((err as CreditsError).code).toBe('PRICE_NOT_CONFIGURED');
  });

  it('新版本生效后按新价格计算，旧记录保留旧版本号', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    const userId = await makeUser(prisma);
    const base = { userId, kind: 'TOOL' as const, provider: 'builtin', model: 'web_search' };
    const r1 = await usage.recordUsage(prisma, { ...base, idempotencyKey: 'a' });
    await usage.createPriceVersion(prisma, { ...PRICES, tools: { web_search: 10 } });
    const r2 = await usage.recordUsage(prisma, { ...base, units: 2, idempotencyKey: 'b' });
    expect(r1.record).toMatchObject({ credits: 3, priceVersion: 1 });
    expect(r2.record).toMatchObject({ credits: 20, priceVersion: 2 });
  });

  it('未到生效时间的版本不生效', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    await usage.createPriceVersion(
      prisma,
      { ...PRICES, tools: { web_search: 99 } },
      new Date(Date.now() + 3_600_000),
    );
    expect((await usage.getActivePriceVersion(prisma)).version).toBe(1);
  });

  it('同一幂等键但参数不同被拒绝（CR）', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    const userId = await makeUser(prisma);
    const other = await makeUser(prisma);
    const base = {
      userId,
      kind: 'LLM' as const,
      provider: 'mock',
      model: 'm',
      inputTokens: 100,
      idempotencyKey: 'dup',
    };
    await usage.recordUsage(prisma, base);
    await expect(usage.recordUsage(prisma, { ...base, inputTokens: 200 })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    await expect(usage.recordUsage(prisma, { ...base, userId: other })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it('用量不能记到他人的冻结上（CR）', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    const owner = await makeUser(prisma, 100);
    const other = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, owner, 50, {}, 'job:o');
    await expect(
      usage.recordUsage(prisma, {
        userId: other,
        holdId: hold.id,
        kind: 'TOOL',
        provider: 'builtin',
        model: 'web_search',
        idempotencyKey: 'x',
      }),
    ).rejects.toMatchObject({ code: 'HOLD_NOT_FOUND' });
    await expect(
      prisma.usageRecord.create({
        data: {
          userId: owner,
          holdId: '00000000-0000-4000-8000-000000000000',
          kind: 'TOOL',
          provider: 'b',
          priceVersion: 1,
          credits: 1,
          idempotencyKey: 'fk',
        },
      }),
    ).rejects.toThrow(/usage_records_hold_id_fkey|Foreign key/);
    expect(await prisma.usageRecord.count()).toBe(0);
  });

  it('事务内读到的价格不进入共享缓存（CR）', async () => {
    await usage.createPriceVersion(prisma, PRICES);
    usage.clearPriceCache();
    await expect(
      prisma.$transaction(async (tx) => {
        await usage.createPriceVersion(tx, { ...PRICES, tools: { web_search: 99 } });
        expect((await usage.getActivePriceVersion(tx)).version).toBe(2);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect((await usage.getActivePriceVersion(prisma)).version).toBe(1);
  });

  it('消耗 190/200 时预估 20 的调用不可执行', async () => {
    await usage.createPriceVersion(prisma, {
      ...PRICES,
      tools: { big: 190 },
    });
    const userId = await makeUser(prisma, 500);
    const { hold } = await credits.hold(prisma, userId, 200, {}, 'job:budget');
    await usage.recordUsage(prisma, {
      userId,
      holdId: hold.id,
      kind: 'TOOL',
      provider: 'builtin',
      model: 'big',
      idempotencyKey: 'big-1',
    });
    expect(await usage.getConsumed(prisma, hold.id)).toBe(190);
    expect(await usage.canSpend(prisma, hold.id, 20)).toBe(false);
    expect(await usage.canSpend(prisma, hold.id, 10)).toBe(true);
    await credits.settle(prisma, hold.id, 190);
    expect(await usage.canSpend(prisma, hold.id, 0)).toBe(false);
  });
});
