import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { resetDatabase } from '../src/test-utils/reset';
import * as credits from '../src/repositories/credits';
import { makeUser } from './credits-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
beforeEach(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

describe('REQ-006 对账', () => {
  it('正常流程后无差异', async () => {
    const a = await makeUser(prisma, 100);
    const b = await makeUser(prisma, 0);
    const h1 = await credits.hold(prisma, a, 30, {}, 'h1');
    await credits.hold(prisma, a, 20, {}, 'h2');
    await credits.settle(prisma, h1.hold.id, 12);
    await credits.adjust(prisma, {
      userId: b,
      delta: 7,
      reason: 'r',
      actorId: a,
      businessKey: 'adj',
    });
    expect(await credits.reconcile(prisma)).toEqual([]);
  });

  it('篡改账户余额后能检出', async () => {
    const a = await makeUser(prisma, 100);
    const b = await makeUser(prisma, 100);
    await credits.hold(prisma, b, 10, {}, 'hb');
    await prisma.$executeRaw`UPDATE credit_accounts SET available = available + 5 WHERE user_id = ${a}::uuid`;
    await prisma.$executeRaw`UPDATE credit_accounts SET held = held - 10, available = available + 10 WHERE user_id = ${b}::uuid`;
    const diffs = await credits.reconcile(prisma);
    expect(diffs).toHaveLength(2);
    expect(diffs.find((d) => d.userId === a)).toMatchObject({
      available: 105,
      ledgerAvailable: 100,
    });
    expect(diffs.find((d) => d.userId === b)).toMatchObject({
      held: 0,
      ledgerHeld: 10,
      holdsHeld: 10,
    });
  });

  it('冻结记录与账户不一致时检出', async () => {
    const a = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, a, 10, {}, 'h');
    await prisma.$executeRaw`UPDATE credit_holds SET status = 'RELEASED', consumed = 0, finalized_at = now() WHERE id = ${hold.id}::uuid`;
    expect(await credits.reconcile(prisma)).toEqual([
      expect.objectContaining({ userId: a, held: 10, holdsHeld: 0 }),
    ]);
  });
});
