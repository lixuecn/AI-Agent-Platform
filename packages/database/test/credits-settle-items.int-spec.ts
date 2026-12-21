import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { CreditsError } from '../src/errors';
import * as credits from '../src/repositories/credits';
import { resetDatabase } from '../src/test-utils/reset';
import { balance, makeJobRefs, makeUser } from './credits-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
beforeEach(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: unknown) => (e instanceof CreditsError ? e.code : String(e)),
  );

const item = (amount: number) => ({ quoteItemId: randomUUID(), amount });

async function hold400() {
  const userId = await makeUser(prisma, 1000);
  const { hold } = await credits.hold(
    prisma,
    userId,
    400,
    await makeJobRefs(prisma, userId),
    `job-hold:${randomUUID()}`,
  );
  return { userId, hold };
}

describe('11 REQ-003 按报价项部分结算', () => {
  it('PRD 示例：冻结 400，三项全部交付 → 消费 330、释放 70；冻结记录报价与结算明细', async () => {
    const { userId, hold } = await hold400();
    expect(hold.quoteId).not.toBeNull();
    const items = [item(100), item(120), item(80)];
    const r = await credits.settleItems(prisma, hold.id, {
      items,
      platformFee: 30,
      businessKey: `settle:${hold.id}:v1`,
    });
    expect(r.applied).toBe(true);
    expect(r.hold).toMatchObject({ status: 'SETTLED', consumed: 330, platformFee: 30 });
    expect(r.hold.settlementItems).toEqual(items);
    expect(await balance(prisma, userId)).toEqual({ available: 670, held: 0 });
    const ledger = await prisma.creditLedger.findMany({
      where: { holdId: hold.id },
      orderBy: { type: 'asc' },
    });
    expect(ledger.map((l) => [l.type, l.deltaAvailable, l.deltaHeld])).toEqual([
      ['HOLD', -400, 400],
      ['SETTLE', 0, -330],
      ['RELEASE', 70, -70],
    ]);
    expect(await credits.reconcile(prisma)).toEqual([]);
  });

  it('部分交付：只按已交付的 2 项及其平台费结算，其余释放', async () => {
    const { userId, hold } = await hold400();
    // 100 + 120 = 220，平台费 ceil(22) = 22
    const r = await credits.settleItems(prisma, hold.id, {
      items: [item(100), item(120)],
      platformFee: 22,
      businessKey: `settle:${hold.id}`,
    });
    expect(r.hold).toMatchObject({ status: 'SETTLED', consumed: 242 });
    expect(await balance(prisma, userId)).toEqual({ available: 758, held: 0 });
  });

  it('没有交付项：全部释放（RELEASED），不能单独收平台费', async () => {
    const { userId, hold } = await hold400();
    expect(
      await codeOf(
        credits.settleItems(prisma, hold.id, { items: [], platformFee: 5, businessKey: 'k0' }),
      ),
    ).toBe('INVALID_AMOUNT');
    const r = await credits.settleItems(prisma, hold.id, {
      items: [],
      platformFee: 0,
      businessKey: 'k1',
    });
    expect(r.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
    expect(await balance(prisma, userId)).toEqual({ available: 1000, held: 0 });
  });

  it('同一业务键重复结算返回首次结果；已被其他结算或释放处理的冻结不能再结算', async () => {
    const { userId, hold } = await hold400();
    const input = { items: [item(100)], platformFee: 10, businessKey: `settle:${hold.id}` };
    expect((await credits.settleItems(prisma, hold.id, input)).applied).toBe(true);
    const again = await credits.settleItems(prisma, hold.id, input);
    expect(again).toMatchObject({ applied: false, hold: { consumed: 110 } });
    expect(
      await codeOf(credits.settleItems(prisma, hold.id, { ...input, businessKey: 'other' })),
    ).toBe('HOLD_FINALIZED');
    expect(await balance(prisma, userId)).toEqual({ available: 890, held: 0 });

    // 已释放的冻结
    const h2 = await credits.hold(prisma, userId, 50, {}, `h2:${randomUUID()}`);
    await credits.release(prisma, h2.hold.id, { reason: 'USER_CANCELLED' });
    expect(
      await codeOf(
        credits.settleItems(prisma, h2.hold.id, {
          items: [item(10)],
          platformFee: 1,
          businessKey: 'x',
        }),
      ),
    ).toBe('HOLD_FINALIZED');
    // 同一业务键不能用在另一个冻结上
    const h3 = await credits.hold(prisma, userId, 50, {}, `h3:${randomUUID()}`);
    expect(await codeOf(credits.settleItems(prisma, h3.hold.id, input))).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
    expect(await credits.reconcile(prisma)).toEqual([]);
  });

  it('并发结算（不同业务键、不同连接）只生效一次；余额与冻结始终非负（AT-24、AT-25）', async () => {
    const { userId, hold } = await hold400();
    const workers = [0, 1, 2].map(() => createPrismaClient(process.env.DATABASE_URL_TEST!));
    try {
      const results = await Promise.all(
        workers.map((w, i) =>
          codeOf(
            credits.settleItems(w, hold.id, {
              items: [item(100 + i), item(120)],
              platformFee: 23,
              businessKey: `concurrent:${i}`,
            }),
          ),
        ),
      );
      expect(results.filter((r) => r === 'OK')).toHaveLength(1);
      expect(results.filter((r) => r === 'HOLD_FINALIZED')).toHaveLength(2);
    } finally {
      await Promise.all(workers.map((w) => w.$disconnect()));
    }
    const final = await prisma.creditHold.findUniqueOrThrow({ where: { id: hold.id } });
    const b = await balance(prisma, userId);
    expect(b.held).toBe(0);
    expect(b.available).toBe(1000 - final.consumed!);
    expect(await prisma.creditLedger.count({ where: { holdId: hold.id, type: 'SETTLE' } })).toBe(1);
    expect(await credits.reconcile(prisma)).toEqual([]);
  });

  it('参数校验：超过冻结金额、负数、重复报价项被拒绝且不改变余额', async () => {
    const { userId, hold } = await hold400();
    const dup = item(10);
    for (const input of [
      { items: [item(390)], platformFee: 39 }, // 429 > 400
      { items: [item(-1)], platformFee: 0 },
      { items: [item(10)], platformFee: -1 },
      { items: [dup, dup], platformFee: 2 },
    ])
      expect(
        await codeOf(credits.settleItems(prisma, hold.id, { ...input, businessKey: 'p' })),
      ).toBe('INVALID_AMOUNT');
    expect(
      await codeOf(
        credits.settleItems(prisma, randomUUID(), { items: [], platformFee: 0, businessKey: 'q' }),
      ),
    ).toBe('HOLD_NOT_FOUND');
    expect(await balance(prisma, userId)).toEqual({ available: 600, held: 400 });
    expect((await prisma.creditHold.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'HELD',
    );
  });

  it('CR：冻结幂等比较报价、任务、运行关联；同键同金额不同报价返回冲突，相同关联（大小写不同）返回原冻结', async () => {
    const userId = await makeUser(prisma, 1000);
    const { jobId, quoteId } = await makeJobRefs(prisma, userId);
    const other = await makeJobRefs(prisma, userId);
    const first = await credits.hold(prisma, userId, 330, { jobId, quoteId }, 'job:q');
    const same = await credits.hold(
      prisma,
      userId,
      330,
      { jobId: jobId.toUpperCase(), quoteId: quoteId.toUpperCase() },
      'job:q',
    );
    expect(same).toMatchObject({ created: false, hold: { id: first.hold.id } });
    for (const refs of [
      { jobId, quoteId: other.quoteId },
      { jobId: other.jobId, quoteId },
      { jobId, quoteId, runId: randomUUID() },
      { jobId },
    ])
      expect(await codeOf(credits.hold(prisma, userId, 330, refs, 'job:q'))).toBe(
        'IDEMPOTENCY_CONFLICT',
      );
    // 终态后的重放同样校验关联
    await credits.release(prisma, first.hold.id, { reason: 'USER_CANCELLED' });
    expect(
      await codeOf(credits.hold(prisma, userId, 330, { jobId, quoteId: other.quoteId }, 'job:q')),
    ).toBe('IDEMPOTENCY_CONFLICT');
    expect(await balance(prisma, userId)).toEqual({ available: 1000, held: 0 });
  });

  it('CR：大小写不同的同一报价项不能在一次结算中重复计费', async () => {
    const { hold } = await hold400();
    const q = randomUUID();
    expect(
      await codeOf(
        credits.settleItems(prisma, hold.id, {
          items: [
            { quoteItemId: q, amount: 100 },
            { quoteItemId: q.toUpperCase(), amount: 100 },
          ],
          platformFee: 20,
          businessKey: 'dup-case',
        }),
      ),
    ).toBe('INVALID_AMOUNT');
    const r = await credits.settleItems(prisma, hold.id, {
      items: [{ quoteItemId: q.toUpperCase(), amount: 100 }],
      platformFee: 10,
      businessKey: 'ok',
    });
    expect(r.hold.settlementItems).toEqual([{ quoteItemId: q, amount: 100 }]);
  });

  it('数据库约束：结算明细只能出现在终态冻结上，且与业务键、平台费同时存在', async () => {
    const { hold } = await hold400();
    expect(
      await codeOf(
        prisma.creditHold.update({
          where: { id: hold.id },
          data: { settlementKey: 'raw', settlementItems: [], platformFee: 0 },
        }),
      ),
    ).toMatch(/credit_holds_settlement_fields/);
  });
});
