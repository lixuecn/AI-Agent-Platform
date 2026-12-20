import {
  calcCredits,
  PriceNotConfiguredError,
  type PriceTable,
  priceTableSchema,
  type UsageInput,
} from '@agent-studio/contracts';
import type { PriceVersion, PrismaClient, UsageRecord } from '../generated/prisma/client';
import { CreditsError } from '../errors';
import { type Db, inTransaction, type TransactionClient } from './db';

/** 定价与用量仓储（03 DES-003）。 */

export interface ActivePrice {
  version: number;
  table: PriceTable;
}

const CACHE_MS = 60_000;
/** 按数据库客户端隔离的缓存；事务内读到的价格不进缓存（事务可能回滚）。 */
let cache = new WeakMap<object, { value: ActivePrice; at: number }>();

function isRootClient(db: Db): db is PrismaClient {
  return typeof (db as PrismaClient).$transaction === 'function';
}

/** 测试或新建版本后清除进程内缓存。 */
export function clearPriceCache(): void {
  cache = new WeakMap();
}

/** 价格版本发布的事务级咨询锁键（任意固定值，全库唯一用途）。 */
const PRICE_VERSION_LOCK = 4_030_101;

/**
 * 在持有价格版本锁的事务中执行：所有“读取当前价格 → 决定 → 新建版本”的流程必须在锁内完成，
 * 避免种子补齐与价格发布交错，以旧价格生成更高版本而使计划版本永不生效（04 CR）。
 * 已在事务内时复用该事务；同一事务重复加锁不会阻塞。
 */
export function withPriceVersionLock<T>(
  db: Db,
  fn: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  return inTransaction(db, async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${PRICE_VERSION_LOCK})`);
    return fn(tx);
  });
}

/** 新建价格版本（版本号递增，已有版本不可修改，REQ-004.01）。在价格版本锁内分配版本号。 */
export async function createPriceVersion(
  db: Db,
  items: PriceTable,
  effectiveFrom: Date = new Date(),
): Promise<PriceVersion> {
  const table = priceTableSchema.parse(items);
  const created = await withPriceVersionLock(db, async (tx) => {
    const last = await tx.priceVersion.aggregate({ _max: { version: true } });
    return tx.priceVersion.create({
      data: { version: (last._max.version ?? 0) + 1, items: table, effectiveFrom },
    });
  });
  clearPriceCache();
  return created;
}

/** 当前生效版本：effective_from 已到的最大版本号，进程内缓存 60 秒。 */
export async function getActivePriceVersion(db: Db, now: Date = new Date()): Promise<ActivePrice> {
  const cacheable = isRootClient(db);
  const hit = cacheable ? cache.get(db) : undefined;
  if (hit && now.getTime() - hit.at < CACHE_MS) return hit.value;
  const row = await db.priceVersion.findFirst({
    where: { effectiveFrom: { lte: now } },
    orderBy: { version: 'desc' },
  });
  if (!row) throw new CreditsError('PRICE_NOT_CONFIGURED', '尚未配置价格版本');
  const value = { version: row.version, table: priceTableSchema.parse(row.items) };
  if (cacheable) cache.set(db, { value, at: now.getTime() });
  return value;
}

export interface RecordUsageInput extends UsageInput {
  userId: string;
  idempotencyKey: string;
  holdId?: string | null;
  jobId?: string | null;
  runId?: string | null;
  nodeRunId?: string | null;
}

/** 按价格计算积分，不写库；未配置单价抛 PRICE_NOT_CONFIGURED。 */
export async function estimateCredits(db: Db, usage: UsageInput): Promise<number> {
  const price = await getActivePriceVersion(db);
  return priceOrThrow(price.table, usage);
}

function priceOrThrow(table: PriceTable, usage: UsageInput): number {
  try {
    return calcCredits(table, usage);
  } catch (err) {
    if (err instanceof PriceNotConfiguredError)
      throw new CreditsError('PRICE_NOT_CONFIGURED', err.message);
    throw err;
  }
}

/** 同一幂等键必须对应同一次调用：用户、冻结、类型、模型与用量都一致，否则拒绝（不静默丢弃计费）。 */
function assertSameUsage(existing: UsageRecord, input: RecordUsageInput): UsageRecord {
  const same =
    existing.userId === input.userId &&
    existing.holdId === (input.holdId ?? null) &&
    existing.kind === input.kind &&
    existing.provider === input.provider &&
    existing.model === (input.model ?? null) &&
    existing.inputTokens === (input.inputTokens ?? 0) &&
    existing.outputTokens === (input.outputTokens ?? 0) &&
    existing.units === (input.kind === 'LLM' ? 0 : (input.units ?? 1));
  if (!same) throw new CreditsError('IDEMPOTENCY_CONFLICT', '幂等键已被不同的用量记录使用');
  return existing;
}

/** 写入用量（REQ-004.02 / 004.04）：同一 idempotencyKey 只记录一次，重复写入返回已有记录。 */
export async function recordUsage(
  db: Db,
  input: RecordUsageInput,
): Promise<{ record: UsageRecord; created: boolean }> {
  if (!input.idempotencyKey) throw new CreditsError('INVALID_AMOUNT', '幂等键不能为空');
  const existing = await db.usageRecord.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing) return { record: assertSameUsage(existing, input), created: false };
  if (input.holdId) {
    // 用量只能记到本人的冻结上，否则会消耗他人的预算（外键另行保证冻结存在）
    const h = await db.creditHold.findUnique({
      where: { id: input.holdId },
      select: { userId: true },
    });
    if (!h || h.userId !== input.userId)
      throw new CreditsError('HOLD_NOT_FOUND', '冻结记录不存在或不属于该用户');
  }
  const price = await getActivePriceVersion(db);
  const credits = priceOrThrow(price.table, input);
  const { count } = await db.usageRecord.createMany({
    data: [
      {
        userId: input.userId,
        holdId: input.holdId ?? null,
        jobId: input.jobId ?? null,
        runId: input.runId ?? null,
        nodeRunId: input.nodeRunId ?? null,
        kind: input.kind,
        provider: input.provider,
        model: input.model ?? null,
        inputTokens: input.inputTokens ?? 0,
        outputTokens: input.outputTokens ?? 0,
        units: input.kind === 'LLM' ? 0 : (input.units ?? 1),
        priceVersion: price.version,
        credits,
        idempotencyKey: input.idempotencyKey,
      },
    ],
    skipDuplicates: true,
  });
  const record = await db.usageRecord.findUniqueOrThrow({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (count === 1) return { record, created: true };
  return { record: assertSameUsage(record, input), created: false };
}

/** 冻结关联的已消耗积分（REQ-004.03）。 */
export async function getConsumed(db: Db, holdId: string): Promise<number> {
  const agg = await db.usageRecord.aggregate({ where: { holdId }, _sum: { credits: true } });
  return agg._sum.credits ?? 0;
}

/** 预算检查：冻结仍为 HELD 且 已消耗 + 预估 ≤ 冻结额 时才可执行。 */
export async function canSpend(db: Db, holdId: string, estimate: number): Promise<boolean> {
  if (!Number.isSafeInteger(estimate) || estimate < 0)
    throw new CreditsError('INVALID_AMOUNT', '预估积分必须是非负整数');
  const h = await db.creditHold.findUnique({ where: { id: holdId } });
  if (!h) throw new CreditsError('HOLD_NOT_FOUND', '冻结记录不存在');
  if (h.status !== 'HELD') return false;
  return (await getConsumed(db, holdId)) + estimate <= h.amount;
}
