import { randomUUID } from 'node:crypto';
import type { CreditHold, CreditLedger, Prisma } from '../generated/prisma/client';
import { CreditsError } from '../errors';
import { type Db, inTransaction, type TransactionClient } from './db';
import { canonicalUuid, canonicalUuidOrNull } from './ids';

/**
 * 积分仓储（03 DES-002 / DES-004）。账户余额只在这里变更，每次变更同时写追加式流水；
 * 流水 business_key 唯一，保证同一业务动作重复调用只生效一次。
 */

export const DEFAULT_ADJUST_MAX = 100_000;

export interface HoldRefs {
  jobId?: string | null;
  runId?: string | null;
  /** 11：冻结对应的报价快照 */
  quoteId?: string | null;
}

export interface HoldResult {
  hold: CreditHold;
  /** false 表示同一业务键的冻结已存在，本次未扣减。 */
  created: boolean;
}

export type FinalizeReason =
  'USER_CANCELLED' | 'PLATFORM_FAILURE' | 'FAILED' | 'COMPLETED' | string;

function invalid(message: string): CreditsError {
  return new CreditsError('INVALID_AMOUNT', message);
}

function requireInt(n: number, min: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < min) throw invalid(`${what}必须是不小于 ${min} 的整数`);
}

async function assertAccount(tx: TransactionClient, userId: string): Promise<void> {
  const exists = await tx.creditAccount.findUnique({ where: { userId }, select: { userId: true } });
  if (!exists) throw new CreditsError('ACCOUNT_NOT_FOUND', '积分账户不存在');
}

/** 可用余额扣减：条件更新保证并发下不出现负余额。 */
async function debitAvailable(
  tx: TransactionClient,
  userId: string,
  amount: number,
  toHeld: boolean,
): Promise<void> {
  const { count } = await tx.creditAccount.updateMany({
    where: { userId, available: { gte: amount } },
    data: { available: { decrement: amount }, ...(toHeld ? { held: { increment: amount } } : {}) },
  });
  if (count === 0) {
    await assertAccount(tx, userId);
    throw new CreditsError('INSUFFICIENT_CREDITS', '可用积分不足');
  }
}

// ───────────── 开户 ─────────────

/** 开户并发放注册赠送（REQ-001）。重复调用不产生第二份赠送。 */
export async function openAccount(db: Db, userId: string, grant: number): Promise<void> {
  requireInt(grant, 0, '赠送额');
  return inTransaction(db, async (tx) => {
    await tx.creditAccount.createMany({ data: [{ userId }], skipDuplicates: true });
    if (grant === 0) return;
    const { count } = await tx.creditLedger.createMany({
      data: [
        {
          userId,
          businessKey: `signup:${userId}`,
          type: 'GRANT_SIGNUP',
          deltaAvailable: grant,
          deltaHeld: 0,
          reason: '注册赠送',
        },
      ],
      skipDuplicates: true,
    });
    if (count === 1) {
      await tx.creditAccount.update({
        where: { userId },
        data: { available: { increment: grant } },
      });
    }
  });
}

// ───────────── 冻结 ─────────────

/**
 * 冻结预算（REQ-002）。先以 ON CONFLICT DO NOTHING 占住业务键：并发的同键请求会等待前者提交后返回已有冻结，
 * 不会重复扣减；余额不足时抛 INSUFFICIENT_CREDITS，调用方事务回滚后不留任何记录。
 */
export async function hold(
  db: Db,
  userId: string,
  amount: number,
  refs: HoldRefs,
  businessKey: string,
): Promise<HoldResult> {
  requireInt(amount, 1, '冻结金额');
  if (!businessKey) throw invalid('业务键不能为空');
  return inTransaction(db, async (tx) => {
    const id = randomUUID();
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO credit_holds (id, user_id, amount, status, job_id, run_id, quote_id, business_key)
      VALUES (${id}::uuid, ${userId}::uuid, ${amount}, 'HELD', ${refs.jobId ?? null}::uuid,
              ${refs.runId ?? null}::uuid, ${refs.quoteId ?? null}::uuid, ${businessKey})
      ON CONFLICT (business_key) DO NOTHING
      RETURNING id`;
    if (inserted.length === 0) {
      const existing = await tx.creditHold.findUniqueOrThrow({ where: { businessKey } });
      // 关联（任务、运行、报价）也是参数的一部分：同键不同报价不能复用旧冻结
      const sameRefs =
        existing.jobId === canonicalUuidOrNull(refs.jobId, '任务 ID') &&
        existing.runId === canonicalUuidOrNull(refs.runId, '运行 ID') &&
        existing.quoteId === canonicalUuidOrNull(refs.quoteId, '报价 ID');
      if (existing.userId !== userId || existing.amount !== amount || !sameRefs) {
        throw new CreditsError('IDEMPOTENCY_CONFLICT', '业务键已被不同参数的冻结使用');
      }
      return { hold: existing, created: false };
    }
    await debitAvailable(tx, userId, amount, true);
    await tx.creditLedger.create({
      data: {
        userId,
        businessKey: `hold:${id}`,
        type: 'HOLD',
        deltaAvailable: -amount,
        deltaHeld: amount,
        holdId: id,
        jobId: refs.jobId ?? null,
        runId: refs.runId ?? null,
      },
    });
    return { hold: await tx.creditHold.findUniqueOrThrow({ where: { id } }), created: true };
  });
}

/**
 * 21 追加冻结（切换到更贵的服务、用户确认后）：在仍为 HELD 的冻结上增加 `extra`，从可用积分扣减并记一条 HOLD 流水
 * （业务键唯一：同一业务动作重复调用不重复扣减，返回 created=false）。可用积分不足抛 INSUFFICIENT_CREDITS；
 * 冻结已结束抛 HOLD_FINALIZED。对账口径不变：held = Σ HELD 冻结金额 = Σ delta_held。
 */
export async function increaseHold(
  db: Db,
  holdId: string,
  extra: number,
  businessKey: string,
): Promise<HoldResult> {
  requireInt(extra, 1, '追加冻结金额');
  if (!businessKey) throw invalid('业务键不能为空');
  return inTransaction(db, async (tx) => {
    const h = await lockHold(tx, holdId);
    const done = await tx.creditLedger.findUnique({ where: { businessKey } });
    if (done) {
      if (done.holdId !== h.id || done.deltaHeld !== extra)
        throw new CreditsError('IDEMPOTENCY_CONFLICT', '业务键已被不同参数的追加冻结使用');
      return { hold: h, created: false };
    }
    if (h.status !== 'HELD') throw new CreditsError('HOLD_FINALIZED', '冻结已结束，不能追加');
    await debitAvailable(tx, h.userId, extra, true);
    await tx.creditLedger.create({
      data: {
        userId: h.userId,
        businessKey,
        type: 'HOLD',
        deltaAvailable: -extra,
        deltaHeld: extra,
        holdId: h.id,
        jobId: h.jobId,
        runId: h.runId,
      },
    });
    const hold = await tx.creditHold.update({
      where: { id: h.id },
      data: { amount: { increment: extra } },
    });
    return { hold, created: true };
  });
}

// ───────────── 结算 / 释放 ─────────────

/** 锁定冻结行：同一冻结的并发结算/释放串行化，终态只能到达一次（REQ-003.03）。 */
async function lockHold(tx: TransactionClient, holdId: string): Promise<CreditHold> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM credit_holds WHERE id = ${holdId}::uuid FOR UPDATE`;
  if (locked.length === 0) throw new CreditsError('HOLD_NOT_FOUND', '冻结记录不存在');
  return tx.creditHold.findUniqueOrThrow({ where: { id: holdId } });
}

/** 在已锁定的 HELD 冻结上完成终态：消耗记 SETTLE，剩余退回可用记 RELEASE。 */
async function finalizeLocked(
  tx: TransactionClient,
  h: CreditHold,
  consumed: number,
  mode: 'settle' | 'release',
  reason: string | null,
  extra: Prisma.CreditHoldUpdateInput = {},
): Promise<CreditHold> {
  if (consumed > h.amount) throw invalid('消耗不能超过冻结金额');
  const remainder = h.amount - consumed;
  await tx.creditAccount.update({
    where: { userId: h.userId },
    data: { held: { decrement: h.amount }, available: { increment: remainder } },
  });
  const base = { userId: h.userId, holdId: h.id, jobId: h.jobId, runId: h.runId, reason };
  if (consumed > 0) {
    await tx.creditLedger.create({
      data: {
        ...base,
        businessKey: `settle:${h.id}`,
        type: 'SETTLE',
        deltaAvailable: 0,
        deltaHeld: -consumed,
      },
    });
  }
  if (remainder > 0) {
    await tx.creditLedger.create({
      data: {
        ...base,
        businessKey: `release:${h.id}`,
        type: 'RELEASE',
        deltaAvailable: remainder,
        deltaHeld: -remainder,
      },
    });
  }
  const status = mode === 'settle' && consumed > 0 ? 'SETTLED' : 'RELEASED';
  return tx.creditHold.update({
    where: { id: h.id },
    data: { status, consumed, releaseReason: reason, finalizedAt: new Date(), ...extra },
  });
}

async function finalize(
  db: Db,
  holdId: string,
  consumed: number,
  mode: 'settle' | 'release',
  reason: string | null,
): Promise<CreditHold> {
  requireInt(consumed, 0, '消耗');
  return inTransaction(db, async (tx) => {
    const h = await lockHold(tx, holdId);
    if (h.status !== 'HELD') return h;
    return finalizeLocked(tx, h, consumed, mode, reason);
  });
}

/** 结算（REQ-003.01）：消耗部分记 SETTLE，剩余退回可用；consumed=0 时状态为 RELEASED。幂等。 */
export async function settle(db: Db, holdId: string, consumed: number): Promise<CreditHold> {
  return finalize(db, holdId, consumed, 'settle', null);
}

/**
 * 释放（REQ-003.02）：失败或取消。调用方按规则传入消耗：用户取消按实际消耗，平台故障传 0（平台承担）。
 */
export async function release(
  db: Db,
  holdId: string,
  opts: { consumed?: number; reason: FinalizeReason },
): Promise<CreditHold> {
  return finalize(db, holdId, opts.consumed ?? 0, 'release', opts.reason);
}

export interface SettleItem {
  /** 已交付且被保留的报价项（13 quote_items.id） */
  quoteItemId: string;
  /** 该项的服务费（报价快照中的金额） */
  amount: number;
}

export interface SettleItemsInput {
  items: SettleItem[];
  /** 已交付项对应的平台费（按报价快照的费率规则计算） */
  platformFee: number;
  /** 结算业务键：重复调用返回首次结果 */
  businessKey: string;
}

export interface SettleItemsResult {
  hold: CreditHold;
  /** false 表示同一业务键已结算过，本次未变更余额。 */
  applied: boolean;
}

/**
 * 按报价项部分结算（11 REQ-003）：消费 = 已交付项服务费之和 + 对应平台费，其余释放。
 * 同一冻结只最终处理一次：同一业务键重复调用返回首次结果；冻结已被其他结算或释放处理时返回 HOLD_FINALIZED。
 * 没有交付项时消费为 0，冻结全部释放（状态 RELEASED）。技术重试不会产生额外费用。
 */
export async function settleItems(
  db: Db,
  holdId: string,
  input: SettleItemsInput,
): Promise<SettleItemsResult> {
  const { items, platformFee, businessKey } = input;
  if (!businessKey) throw invalid('业务键不能为空');
  requireInt(platformFee, 0, '平台费');
  const seen = new Set<string>();
  const normalized = items.map((i) => {
    requireInt(i.amount, 0, '服务费');
    // 规范化后去重：大小写不同的同一报价项不能重复计费
    const quoteItemId = canonicalUuid(i.quoteItemId, '报价项 ID');
    if (seen.has(quoteItemId)) throw invalid('报价项不能重复');
    seen.add(quoteItemId);
    return { quoteItemId, amount: i.amount };
  });
  const serviceTotal = normalized.reduce((s, i) => s + i.amount, 0);
  if (serviceTotal === 0 && platformFee > 0) throw invalid('没有收费的交付项时不能收取平台费');
  const consumed = serviceTotal + platformFee;
  requireInt(consumed, 0, '消耗');
  return inTransaction(db, async (tx) => {
    const h = await lockHold(tx, holdId);
    if (h.status !== 'HELD') {
      if (h.settlementKey === businessKey) return { hold: h, applied: false };
      throw new CreditsError('HOLD_FINALIZED', '冻结已结算或释放，不能再次处理');
    }
    const other = await tx.creditHold.findUnique({
      where: { settlementKey: businessKey },
      select: { id: true },
    });
    if (other) throw new CreditsError('IDEMPOTENCY_CONFLICT', '业务键已被其他冻结的结算使用');
    const hold = await finalizeLocked(tx, h, consumed, 'settle', null, {
      settlementKey: businessKey,
      settlementItems: normalized,
      platformFee,
    });
    return { hold, applied: true };
  });
}

// ───────────── 调整 / 冲正 ─────────────

export interface AdjustInput {
  userId: string;
  delta: number;
  reason: string;
  actorId: string;
  businessKey: string;
  maxAbs?: number;
}

export interface LedgerResult {
  ledger: CreditLedger;
  /** false 表示同一业务键已处理过，本次未变更余额。 */
  created: boolean;
}

type LedgerData = Prisma.CreditLedgerCreateManyInput;

/**
 * 先以 ON CONFLICT DO NOTHING 占住流水业务键：并发的同键请求会等待前者提交后读到已有流水，
 * 既不会重复变更余额，也不会因唯一冲突中止调用方事务。
 */
async function reserveLedger(
  tx: TransactionClient,
  data: LedgerData,
): Promise<{ row: CreditLedger; created: boolean }> {
  const { count } = await tx.creditLedger.createMany({ data: [data], skipDuplicates: true });
  const row = await tx.creditLedger.findUniqueOrThrow({ where: { businessKey: data.businessKey } });
  return { row, created: count === 1 };
}

/**
 * 系统流水使用的业务键前缀（注册赠送、冻结、结算、释放、冲正）。管理员调整的业务键不得占用，
 * 否则后续系统流水唯一冲突（冻结释放或结算回滚）、或冲正被误判为重放（18 CR S-04）。
 */
const SYSTEM_LEDGER_KEY = /^(signup|hold|settle|release|reversal):/i;

/** 管理员调整（REQ-005.02，服务层）：单次绝对值有上限，扣减不能使余额为负；同一业务键只生效一次。 */
export async function adjust(db: Db, input: AdjustInput): Promise<LedgerResult> {
  const { userId, delta, actorId, businessKey } = input;
  const reason = input.reason?.trim();
  const max = input.maxAbs ?? DEFAULT_ADJUST_MAX;
  if (!Number.isSafeInteger(delta) || delta === 0) throw invalid('调整额必须是非零整数');
  if (Math.abs(delta) > max)
    throw new CreditsError('ADJUST_LIMIT_EXCEEDED', `单次调整不能超过 ${max} 积分`);
  if (!reason) throw invalid('必须填写调整原因');
  if (!businessKey) throw invalid('业务键不能为空');
  if (SYSTEM_LEDGER_KEY.test(businessKey)) throw invalid('业务键不能使用系统保留前缀');
  return inTransaction(db, async (tx) => {
    await assertAccount(tx, userId);
    const { row, created } = await reserveLedger(tx, {
      userId,
      businessKey,
      type: 'ADMIN_ADJUST',
      deltaAvailable: delta,
      deltaHeld: 0,
      actorId,
      reason,
    });
    if (!created) {
      if (row.type !== 'ADMIN_ADJUST' || row.userId !== userId || row.deltaAvailable !== delta)
        throw new CreditsError('IDEMPOTENCY_CONFLICT', '业务键已被不同参数的调整使用');
      return { ledger: row, created: false };
    }
    // 余额不足时抛错，事务回滚连同占位流水一起撤销
    if (delta < 0) await debitAvailable(tx, userId, -delta, false);
    else
      await tx.creditAccount.update({
        where: { userId },
        data: { available: { increment: delta } },
      });
    return { ledger: row, created: true };
  });
}

/** 只有不涉及冻结的流水可以冲正；冻结相关的错误通过调整补偿，避免冻结状态与账户脱节。 */
const REVERSIBLE = new Set(['GRANT_SIGNUP', 'ADMIN_ADJUST']);

/** 冲正（REQ-005.03）：新增反向 REVERSAL 流水，原流水不变；同一流水只能冲正一次。 */
export async function reverse(
  db: Db,
  input: { ledgerId: string; actorId: string; reason: string },
): Promise<LedgerResult> {
  const reason = input.reason?.trim();
  if (!reason) throw invalid('必须填写冲正原因');
  return inTransaction(db, async (tx) => {
    const original = await tx.creditLedger.findUnique({ where: { id: input.ledgerId } });
    if (!original) throw new CreditsError('LEDGER_NOT_FOUND', '流水不存在');
    if (!REVERSIBLE.has(original.type))
      throw new CreditsError('NOT_REVERSIBLE', '该类型流水不能冲正');
    const delta = -original.deltaAvailable;
    const { row, created } = await reserveLedger(tx, {
      userId: original.userId,
      businessKey: `reversal:${original.id}`,
      type: 'REVERSAL',
      deltaAvailable: delta,
      deltaHeld: 0,
      reversalOf: original.id,
      actorId: input.actorId,
      reason,
    });
    if (!created) {
      // 重放必须确实是对该流水的冲正：业务键被其他流水占用时不能假装已冲正（18 CR S-04）
      if (
        row.type !== 'REVERSAL' ||
        row.reversalOf !== original.id ||
        row.userId !== original.userId ||
        row.deltaAvailable !== delta
      )
        throw new CreditsError('IDEMPOTENCY_CONFLICT', '冲正业务键已被其他流水占用');
      return { ledger: row, created: false };
    }
    if (delta < 0) await debitAvailable(tx, original.userId, -delta, false);
    else
      await tx.creditAccount.update({
        where: { userId: original.userId },
        data: { available: { increment: delta } },
      });
    return { ledger: row, created: true };
  });
}

// ───────────── 对账 ─────────────

export interface ReconcileDiff {
  userId: string;
  available: number;
  held: number;
  ledgerAvailable: number;
  ledgerHeld: number;
  holdsHeld: number;
}

/**
 * 对账（REQ-006）：available = Σ delta_available、held = Σ delta_held、held = Σ HELD 冻结金额。
 * 返回不一致的账户；流水存在但账户缺失也视为不一致。
 */
export async function reconcile(db: Db): Promise<ReconcileDiff[]> {
  const rows = await db.$queryRaw<
    {
      user_id: string;
      available: number;
      held: number;
      ledger_available: bigint;
      ledger_held: bigint;
      holds_held: bigint;
    }[]
  >`
    WITH l AS (
      SELECT user_id, SUM(delta_available) AS a, SUM(delta_held) AS h
      FROM credit_ledger GROUP BY user_id
    ), hh AS (
      SELECT user_id, SUM(amount) AS h FROM credit_holds WHERE status = 'HELD' GROUP BY user_id
    ), ids AS (
      SELECT user_id FROM credit_accounts UNION SELECT user_id FROM l UNION SELECT user_id FROM hh
    )
    SELECT ids.user_id::text AS user_id,
           COALESCE(acc.available, 0) AS available, COALESCE(acc.held, 0) AS held,
           COALESCE(l.a, 0)::bigint AS ledger_available, COALESCE(l.h, 0)::bigint AS ledger_held,
           COALESCE(hh.h, 0)::bigint AS holds_held
    FROM ids
    LEFT JOIN credit_accounts acc ON acc.user_id = ids.user_id
    LEFT JOIN l ON l.user_id = ids.user_id
    LEFT JOIN hh ON hh.user_id = ids.user_id
    WHERE acc.user_id IS NULL
       OR acc.available <> COALESCE(l.a, 0)
       OR acc.held <> COALESCE(l.h, 0)
       OR acc.held <> COALESCE(hh.h, 0)
    ORDER BY ids.user_id`;
  return rows.map((r) => ({
    userId: r.user_id,
    available: Number(r.available),
    held: Number(r.held),
    ledgerAvailable: Number(r.ledger_available),
    ledgerHeld: Number(r.ledger_held),
    holdsHeld: Number(r.holds_held),
  }));
}
