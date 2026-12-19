import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { resetDatabase } from '../src/test-utils/reset';
import { createPriceVersion } from '../src/repositories/usage';
import { makeUser } from './credits-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
beforeEach(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

describe('03 DES-001 数据库约束', () => {
  it('余额为负被 CHECK 拒绝', async () => {
    const userId = await makeUser(prisma, 10);
    await expect(
      prisma.creditAccount.update({ where: { userId }, data: { available: -1 } }),
    ).rejects.toThrow(/credit_accounts_non_negative/);
    await expect(
      prisma.creditAccount.update({ where: { userId }, data: { held: -1 } }),
    ).rejects.toThrow(/credit_accounts_non_negative/);
  });

  it('流水禁止 UPDATE 与 DELETE（触发器）', async () => {
    const userId = await makeUser(prisma, 10);
    const row = await prisma.creditLedger.findFirstOrThrow({ where: { userId } });
    await expect(
      prisma.creditLedger.update({ where: { id: row.id }, data: { reason: 'x' } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.creditLedger.delete({ where: { id: row.id } })).rejects.toThrow(
      /append-only/,
    );
    await expect(
      prisma.$executeRaw`UPDATE credit_ledger SET delta_available = 999`,
    ).rejects.toThrow(/append-only/);
  });

  it('价格版本创建后不可修改', async () => {
    const v = await createPriceVersion(prisma, { models: {}, images: {}, tools: {} });
    await expect(
      prisma.priceVersion.update({ where: { id: v.id }, data: { items: { models: {} } } }),
    ).rejects.toThrow(/append-only/);
  });

  it('冻结金额必须为正，消耗不能超过冻结额', async () => {
    const userId = await makeUser(prisma);
    await expect(
      prisma.creditHold.create({ data: { userId, amount: 0, businessKey: 'k0' } }),
    ).rejects.toThrow(/credit_holds_amount_positive/);
    await expect(
      prisma.creditHold.create({ data: { userId, amount: 5, consumed: 6, businessKey: 'k1' } }),
    ).rejects.toThrow(/credit_holds_consumed_range/);
  });
});
