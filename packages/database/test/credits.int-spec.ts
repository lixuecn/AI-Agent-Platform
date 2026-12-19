import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { CreditsError } from '../src/errors';
import { resetDatabase } from '../src/test-utils/reset';
import * as credits from '../src/repositories/credits';
import { balance, makeUser } from './credits-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
beforeEach(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: unknown) => (e instanceof CreditsError ? e.code : String(e)),
  );

async function ledgerSum(userId: string) {
  const agg = await prisma.creditLedger.aggregate({
    where: { userId },
    _sum: { deltaAvailable: true, deltaHeld: true },
  });
  return { available: agg._sum.deltaAvailable ?? 0, held: agg._sum.deltaHeld ?? 0 };
}

describe('REQ-001 开户与赠送', () => {
  it('开户赠送配置额，重复开户不重复赠送', async () => {
    const userId = await makeUser(prisma, 1000);
    await credits.openAccount(prisma, userId, 1000);
    expect(await balance(prisma, userId)).toEqual({ available: 1000, held: 0 });
    const rows = await prisma.creditLedger.findMany({ where: { userId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'GRANT_SIGNUP', businessKey: `signup:${userId}` });
  });

  it('赠送为 0 时只开户不写流水', async () => {
    const userId = await makeUser(prisma, 0);
    expect(await balance(prisma, userId)).toEqual({ available: 0, held: 0 });
    expect(await prisma.creditLedger.count({ where: { userId } })).toBe(0);
  });
});

describe('REQ-002 冻结', () => {
  it('余额 100 时并发 20 个各冻结 10，恰好 10 个成功且余额不为负', async () => {
    const userId = await makeUser(prisma, 100);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        codeOf(credits.hold(prisma, userId, 10, {}, `job:${i}`)),
      ),
    );
    expect(results.filter((r) => r === 'OK')).toHaveLength(10);
    expect(results.filter((r) => r === 'INSUFFICIENT_CREDITS')).toHaveLength(10);
    expect(await balance(prisma, userId)).toEqual({ available: 0, held: 100 });
    expect(await prisma.creditHold.count({ where: { userId } })).toBe(10);
    expect(await ledgerSum(userId)).toEqual({ available: 0, held: 100 });
  });

  it('同一业务键（含并发）只冻结一次', async () => {
    const userId = await makeUser(prisma, 100);
    const [a, b, c] = await Promise.all([
      credits.hold(prisma, userId, 30, { jobId: null }, 'job:x'),
      credits.hold(prisma, userId, 30, {}, 'job:x'),
      credits.hold(prisma, userId, 30, {}, 'job:x'),
    ]);
    expect(new Set([a.hold.id, b.hold.id, c.hold.id]).size).toBe(1);
    expect([a, b, c].filter((r) => r.created)).toHaveLength(1);
    expect(await balance(prisma, userId)).toEqual({ available: 70, held: 30 });
  });

  it('同一业务键但金额不同被拒绝', async () => {
    const userId = await makeUser(prisma, 100);
    await credits.hold(prisma, userId, 30, {}, 'job:y');
    expect(await codeOf(credits.hold(prisma, userId, 40, {}, 'job:y'))).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
  });

  it('余额不足不写任何记录', async () => {
    const userId = await makeUser(prisma, 5);
    expect(await codeOf(credits.hold(prisma, userId, 10, {}, 'job:z'))).toBe(
      'INSUFFICIENT_CREDITS',
    );
    expect(await prisma.creditHold.count()).toBe(0);
    expect(await prisma.creditLedger.count({ where: { type: 'HOLD' } })).toBe(0);
  });

  it('非法金额与不存在的账户', async () => {
    const userId = await makeUser(prisma, 5);
    expect(await codeOf(credits.hold(prisma, userId, 0, {}, 'a'))).toBe('INVALID_AMOUNT');
    expect(await codeOf(credits.hold(prisma, userId, 1.5, {}, 'b'))).toBe('INVALID_AMOUNT');
    const ghost = '00000000-0000-4000-8000-000000000000';
    expect(await codeOf(credits.hold(prisma, ghost, 1, {}, 'c'))).toMatch(
      /ACCOUNT_NOT_FOUND|Foreign|23503/,
    );
  });

  it('调用方事务回滚时冻结一并撤销', async () => {
    const userId = await makeUser(prisma, 100);
    await expect(
      prisma.$transaction(async (tx) => {
        await credits.hold(tx, userId, 10, {}, 'job:rollback');
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    expect(await balance(prisma, userId)).toEqual({ available: 100, held: 0 });
    expect(await prisma.creditHold.count()).toBe(0);
  });
});

describe('REQ-003 结算与释放', () => {
  it('结算：消耗记 SETTLE，剩余退回；重复调用只生效一次', async () => {
    const userId = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, userId, 50, {}, 'job:s');
    const first = await credits.settle(prisma, hold.id, 20);
    const again = await credits.settle(prisma, hold.id, 20);
    expect(first).toMatchObject({ status: 'SETTLED', consumed: 20 });
    expect(again.status).toBe('SETTLED');
    expect(await balance(prisma, userId)).toEqual({ available: 80, held: 0 });
    const types = (await prisma.creditLedger.findMany({ where: { holdId: hold.id } })).map(
      (r) => r.type,
    );
    expect(types.sort()).toEqual(['HOLD', 'RELEASE', 'SETTLE']);
    expect(await ledgerSum(userId)).toEqual({ available: 80, held: 0 });
  });

  it('并发重复结算只生效一次', async () => {
    const userId = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, userId, 50, {}, 'job:c');
    await Promise.all(Array.from({ length: 5 }, () => credits.settle(prisma, hold.id, 50)));
    expect(await balance(prisma, userId)).toEqual({ available: 50, held: 0 });
    expect(await prisma.creditLedger.count({ where: { holdId: hold.id, type: 'SETTLE' } })).toBe(1);
  });

  it('消耗为 0 的结算状态为 RELEASED；消耗等于冻结额时无 RELEASE 流水', async () => {
    const userId = await makeUser(prisma, 100);
    const a = await credits.hold(prisma, userId, 10, {}, 'a');
    expect((await credits.settle(prisma, a.hold.id, 0)).status).toBe('RELEASED');
    const b = await credits.hold(prisma, userId, 10, {}, 'b');
    await credits.settle(prisma, b.hold.id, 10);
    expect(await prisma.creditLedger.count({ where: { holdId: b.hold.id, type: 'RELEASE' } })).toBe(
      0,
    );
    expect(await balance(prisma, userId)).toEqual({ available: 90, held: 0 });
  });

  it('消耗超过冻结额被拒绝且不改变余额', async () => {
    const userId = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, userId, 10, {}, 'over');
    expect(await codeOf(credits.settle(prisma, hold.id, 11))).toBe('INVALID_AMOUNT');
    expect(await codeOf(credits.settle(prisma, hold.id, -1))).toBe('INVALID_AMOUNT');
    expect(await balance(prisma, userId)).toEqual({ available: 90, held: 10 });
  });

  it('失败释放：平台故障消耗记 0，余额恢复', async () => {
    const userId = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, userId, 40, {}, 'fail');
    const h = await credits.release(prisma, hold.id, { reason: 'PLATFORM_FAILURE' });
    expect(h).toMatchObject({ status: 'RELEASED', consumed: 0, releaseReason: 'PLATFORM_FAILURE' });
    expect(await balance(prisma, userId)).toEqual({ available: 100, held: 0 });
  });

  it('用户取消按实际消耗计费', async () => {
    const userId = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, userId, 40, {}, 'cancel');
    const h = await credits.release(prisma, hold.id, { consumed: 15, reason: 'USER_CANCELLED' });
    expect(h).toMatchObject({ status: 'RELEASED', consumed: 15 });
    expect(await balance(prisma, userId)).toEqual({ available: 85, held: 0 });
  });

  it('先 release 后 settle：第二次不改变余额并返回终态', async () => {
    const userId = await makeUser(prisma, 100);
    const { hold } = await credits.hold(prisma, userId, 40, {}, 'rs');
    await credits.release(prisma, hold.id, { reason: 'FAILED' });
    const after = await credits.settle(prisma, hold.id, 40);
    expect(after.status).toBe('RELEASED');
    expect(await balance(prisma, userId)).toEqual({ available: 100, held: 0 });
  });

  it('不存在的冻结', async () => {
    expect(await codeOf(credits.settle(prisma, '00000000-0000-4000-8000-000000000000', 0))).toBe(
      'HOLD_NOT_FOUND',
    );
  });
});

describe('REQ-005 调整与冲正', () => {
  const admin = '00000000-0000-4000-8000-0000000000aa';

  it('扣减超过余额被拒绝；超过单次上限被拒绝；必须填写原因', async () => {
    const userId = await makeUser(prisma, 100);
    const base = { userId, actorId: admin, reason: '测试' };
    expect(await codeOf(credits.adjust(prisma, { ...base, delta: -101, businessKey: 'a1' }))).toBe(
      'INSUFFICIENT_CREDITS',
    );
    expect(
      await codeOf(credits.adjust(prisma, { ...base, delta: 100_001, businessKey: 'a2' })),
    ).toBe('ADJUST_LIMIT_EXCEEDED');
    expect(
      await codeOf(credits.adjust(prisma, { ...base, delta: 50, maxAbs: 10, businessKey: 'a3' })),
    ).toBe('ADJUST_LIMIT_EXCEEDED');
    expect(
      await codeOf(credits.adjust(prisma, { ...base, reason: '  ', delta: 5, businessKey: 'a4' })),
    ).toBe('INVALID_AMOUNT');
    expect(await balance(prisma, userId)).toEqual({ available: 100, held: 0 });
  });

  it('调整生效且同一业务键只生效一次', async () => {
    const userId = await makeUser(prisma, 100);
    const input = { userId, actorId: admin, reason: '补偿', delta: 25, businessKey: 'adj:1' };
    const a = await credits.adjust(prisma, input);
    const b = await credits.adjust(prisma, input);
    expect(a.ledger.id).toBe(b.ledger.id);
    expect([a.created, b.created]).toEqual([true, false]);
    expect(a.ledger).toMatchObject({ type: 'ADMIN_ADJUST', actorId: admin, reason: '补偿' });
    expect(await balance(prisma, userId)).toEqual({ available: 125, held: 0 });
    await credits.adjust(prisma, { ...input, delta: -125, businessKey: 'adj:2' });
    expect(await balance(prisma, userId)).toEqual({ available: 0, held: 0 });
  });

  it('冲正后余额回到原值，原流水不变，只能冲正一次', async () => {
    const userId = await makeUser(prisma, 100);
    const wrong = await credits.adjust(prisma, {
      userId,
      actorId: admin,
      reason: '误操作',
      delta: 500,
      businessKey: 'adj:wrong',
    });
    const input = { ledgerId: wrong.ledger.id, actorId: admin, reason: '冲正' };
    const [r1, r2] = await Promise.all([
      credits.reverse(prisma, input),
      credits.reverse(prisma, input),
    ]);
    expect(r1.ledger.id).toBe(r2.ledger.id);
    expect([r1.created, r2.created].sort()).toEqual([false, true]);
    expect(r1.ledger).toMatchObject({
      type: 'REVERSAL',
      deltaAvailable: -500,
      reversalOf: wrong.ledger.id,
    });
    expect(await balance(prisma, userId)).toEqual({ available: 100, held: 0 });
    expect(await prisma.creditLedger.findUniqueOrThrow({ where: { id: wrong.ledger.id } })).toEqual(
      wrong.ledger,
    );
  });

  it('并发的同键调整只生效一次且都返回成功（CR）', async () => {
    const userId = await makeUser(prisma, 100);
    const input = { userId, actorId: admin, reason: '扣减', delta: -80, businessKey: 'adj:c' };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => credits.adjust(prisma, input)),
    );
    expect(new Set(results.map((r) => r.ledger.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await balance(prisma, userId)).toEqual({ available: 20, held: 0 });
  });

  it('同键不同参数的调整被拒绝；余额不足的调整不留下占位流水', async () => {
    const userId = await makeUser(prisma, 100);
    const base = { userId, actorId: admin, reason: 'r' };
    await credits.adjust(prisma, { ...base, delta: 5, businessKey: 'k' });
    expect(await codeOf(credits.adjust(prisma, { ...base, delta: 6, businessKey: 'k' }))).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
    expect(await codeOf(credits.adjust(prisma, { ...base, delta: -999, businessKey: 'k2' }))).toBe(
      'INSUFFICIENT_CREDITS',
    );
    expect(await prisma.creditLedger.count({ where: { businessKey: 'k2' } })).toBe(0);
  });

  it('冻结类流水不能冲正；余额不足以冲正时拒绝', async () => {
    const userId = await makeUser(prisma, 100);
    await credits.hold(prisma, userId, 10, {}, 'h');
    const holdRow = await prisma.creditLedger.findFirstOrThrow({ where: { type: 'HOLD' } });
    expect(
      await codeOf(credits.reverse(prisma, { ledgerId: holdRow.id, actorId: admin, reason: 'x' })),
    ).toBe('NOT_REVERSIBLE');
    const grant = await prisma.creditLedger.findFirstOrThrow({ where: { type: 'GRANT_SIGNUP' } });
    expect(
      await codeOf(credits.reverse(prisma, { ledgerId: grant.id, actorId: admin, reason: 'x' })),
    ).toBe('INSUFFICIENT_CREDITS');
  });
});
