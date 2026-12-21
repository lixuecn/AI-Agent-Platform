import { PLATFORM_AGENT_MAX_CONCURRENCY } from '@agent-studio/contracts';
import type { Prisma, PrismaClient } from '@agent-studio/database';

export type LeaseErrorCode =
  /** 已达并发上限：调用方排队或延迟重试（13） */
  | 'SATURATED'
  /** 该调用已有未释放的租约（含待核对） */
  | 'LEASE_HELD'
  /** token 不是当前有效租约：旧持有者的续期、写入被拒绝 */
  | 'STALE_LEASE'
  /** Agent 没有可用于计算并发上限的发布版本 */
  | 'NO_VERSION';

export class LeaseError extends Error {
  constructor(
    readonly code: LeaseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LeaseError';
  }
}

export interface Lease {
  invocationId: string;
  agentId: string;
  fencingToken: bigint;
  expiresAt: Date;
}

type Tx = Prisma.TransactionClient;
const OCCUPYING = ['ACTIVE', 'EXPIRED_PENDING_RECONCILE'] as const;

/** 并发上限 = min(版本声明的 maxConcurrency, 平台上限)；未指定版本时取当前版本。 */
export async function concurrencyLimit(
  db: PrismaClient | Tx,
  agentId: string,
  agentVersionId?: string | null,
): Promise<number | null> {
  const version = agentVersionId
    ? await db.agentVersion.findFirst({
        where: { id: agentVersionId, agentId },
        select: { limits: true },
      })
    : (
        await db.agent.findUnique({
          where: { id: agentId },
          select: { currentVersion: { select: { limits: true } } },
        })
      )?.currentVersion;
  if (!version) return null;
  return limitOf(version.limits);
}

/** 由版本 limits 计算并发上限（单个与批量查询共用这一条规则）。 */
export function limitOf(limits: unknown): number {
  const declared = Number((limits as { maxConcurrency?: unknown } | null)?.maxConcurrency);
  const max = Number.isInteger(declared) && declared > 0 ? declared : 1;
  return Math.min(max, PLATFORM_AGENT_MAX_CONCURRENCY);
}

export interface AcquireParams {
  agentId: string;
  /** 调用锁定的版本；省略时按当前版本计算上限 */
  agentVersionId?: string | null;
  invocationId: string;
  ttlMs: number;
}

/**
 * 获取 Agent 并发租约（10 REQ-002，PRD FR-09 / §7.3）。
 * 以数据库为权威：同一 Agent 的获取在 advisory lock 内串行，“占用数 < 上限”检查与写入原子完成，
 * 多 Worker、多进程都不会越限；占用包括进行中与待核对（过期不代表远程已停止）。
 * fencing token 取自全局序列，单调递增，Redis 丢失也不会回退。
 */
export async function acquireLease(db: PrismaClient, p: AcquireParams): Promise<Lease> {
  if (!(p.ttlMs > 0)) throw new RangeError('ttlMs 必须为正数');
  return db.$transaction(async (tx) => {
    // 锁键用规范化的 UUID 文本：大小写不同的同一 ID 必须拿到同一把锁
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('gov-lease:' || ${p.agentId}::uuid::text, 0))`;
    const limit = await concurrencyLimit(tx, p.agentId, p.agentVersionId);
    if (limit === null) throw new LeaseError('NO_VERSION', 'Agent 没有可执行的发布版本');
    const existing = await tx.serviceLease.findUnique({ where: { invocationId: p.invocationId } });
    if (existing && existing.status !== 'RELEASED')
      throw new LeaseError('LEASE_HELD', '该调用已持有租约或等待核对');
    const current = await tx.serviceLease.count({
      where: { agentId: p.agentId, status: { in: [...OCCUPYING] } },
    });
    if (current >= limit) throw new LeaseError('SATURATED', `服务并发已满（${current}/${limit}）`);
    const seq = await tx.$queryRaw<{ token: bigint }[]>`
      SELECT nextval('service_lease_fence_seq') AS token`;
    const token = seq[0]!.token;
    const expiresAt = new Date(Date.now() + p.ttlMs);
    const data = {
      agentId: p.agentId,
      agentVersionId: p.agentVersionId ?? null,
      fencingToken: token,
      status: 'ACTIVE' as const,
      expiresAt,
      acquiredAt: new Date(),
      releasedAt: null,
    };
    await tx.serviceLease.upsert({
      where: { invocationId: p.invocationId },
      create: { invocationId: p.invocationId, ...data },
      update: data,
    });
    return { invocationId: p.invocationId, agentId: p.agentId, fencingToken: token, expiresAt };
  });
}

/**
 * 同一调用重新发送前原子接管它仍保留的占用（13 CR 第 3 轮 N-02）：
 * 可能已执行的调用在退避或崩溃重放期间不释放占用（远端可能仍在执行），下一次尝试以期望的旧 token 接管，
 * 换发新 token（旧 token 随即失效）、状态回到 ACTIVE、到期时间重设为短租约；不重新计数，因此不会因满载被挤掉。
 * 旧 token 已不匹配或占用已释放时返回 null，由调用方改走 acquireLease。
 */
export async function takeoverLease(
  db: PrismaClient,
  p: AcquireParams & { expectedToken: bigint },
): Promise<Lease | null> {
  if (!(p.ttlMs > 0)) throw new RangeError('ttlMs 必须为正数');
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('gov-lease:' || ${p.agentId}::uuid::text, 0))`;
    const seq = await tx.$queryRaw<{ token: bigint }[]>`
      SELECT nextval('service_lease_fence_seq') AS token`;
    const token = seq[0]!.token;
    const expiresAt = new Date(Date.now() + p.ttlMs);
    const n = await tx.$executeRaw`
      UPDATE service_leases
      SET fencing_token = ${token}, status = 'ACTIVE', expires_at = ${expiresAt}, released_at = NULL
      WHERE invocation_id = ${p.invocationId} AND fencing_token = ${p.expectedToken}
        AND status IN ('ACTIVE', 'EXPIRED_PENDING_RECONCILE')`;
    if (n === 0) return null;
    return { invocationId: p.invocationId, agentId: p.agentId, fencingToken: token, expiresAt };
  });
}

/**
 * 续期（心跳）或异步受理后把占用保留到截止时间：只有当前持有者、且租约尚未过期时可以操作。
 * 已过期（即使清理任务还没把它转为待核对）的租约不能续期，暂停后恢复的旧 Worker 无法重新取得写权限。
 * 截止时间与 clock_timestamp()（语句执行时的实际时间）比较，而不是 now()（事务开始时间）：
 * 调用方可能传入早已开始的事务，在其中等待到租约过期后再操作。
 */
export async function renewLease(
  db: PrismaClient | Tx,
  invocationId: string,
  token: bigint,
  until: number | Date,
): Promise<Date> {
  const expiresAt = typeof until === 'number' ? new Date(Date.now() + until) : until;
  // 只延长不缩短：晚到的心跳不能把异步受理后保留到执行期限的占用改回短租约（13 CR 第 2 轮 I-02）
  const rows = await db.$queryRaw<{ expires_at: Date }[]>`
    UPDATE service_leases SET expires_at = GREATEST(expires_at, ${expiresAt}::timestamptz)
    WHERE invocation_id = ${invocationId} AND fencing_token = ${token}
      AND status = 'ACTIVE' AND expires_at > clock_timestamp()
      AND ${expiresAt}::timestamptz > clock_timestamp()
    RETURNING expires_at`;
  if (rows.length === 0)
    throw new LeaseError('STALE_LEASE', '租约已过期、已失效或已被其他持有者取代');
  return rows[0]!.expires_at;
}

async function releaseWhere(
  db: PrismaClient | Tx,
  invocationId: string,
  token: bigint,
  status: 'ACTIVE' | 'EXPIRED_PENDING_RECONCILE',
): Promise<void> {
  const n =
    status === 'ACTIVE'
      ? await db.$executeRaw`
          UPDATE service_leases SET status = 'RELEASED', released_at = now()
          WHERE invocation_id = ${invocationId} AND fencing_token = ${token}
            AND status = 'ACTIVE' AND expires_at > clock_timestamp()`
      : await db.$executeRaw`
          UPDATE service_leases SET status = 'RELEASED', released_at = now()
          WHERE invocation_id = ${invocationId} AND fencing_token = ${token}
            AND status = 'EXPIRED_PENDING_RECONCILE'`;
  if (n > 0) return;
  const row = await db.serviceLease.findUnique({ where: { invocationId } });
  if (row?.status === 'RELEASED' && row.fencingToken === token) return; // 重复释放幂等
  throw new LeaseError(
    'STALE_LEASE',
    status === 'ACTIVE' ? '租约已过期或已被其他持有者取代，不能释放' : '该占用不在待核对状态',
  );
}

/**
 * 释放占用：持有者在调用到达终态时调用（异步调用直到终态才释放）。只接受未过期的有效租约；
 * 过期后进入待核对，持有者不能再直接释放（远程可能仍在执行），须经核对流程用 releaseReconciledLease 释放。
 */
export function releaseLease(db: PrismaClient | Tx, invocationId: string, token: bigint) {
  return releaseWhere(db, invocationId, token, 'ACTIVE');
}

/**
 * 核对完成后释放待核对的占用（13 的核对流程在确认调用终态、并写入终态的同一事务内调用）。
 * token 取自 expireStaleLeases 返回的清单或租约记录。
 */
export function releaseReconciledLease(db: PrismaClient | Tx, invocationId: string, token: bigint) {
  return releaseWhere(db, invocationId, token, 'EXPIRED_PENDING_RECONCILE');
}

/**
 * 写入调用记录前的 fencing 检查（13 在同一事务内调用）：token 必须是该调用当前有效（ACTIVE 且未过期）的租约。
 * 以 FOR SHARE 锁住租约行直到事务结束，期间不会被释放或被新持有者取代。
 */
export async function assertFence(tx: Tx, invocationId: string, token: bigint): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM service_leases
    WHERE invocation_id = ${invocationId} AND fencing_token = ${token}
      AND status = 'ACTIVE' AND expires_at > clock_timestamp()
    FOR SHARE`;
  if (rows.length === 0) throw new LeaseError('STALE_LEASE', '租约已失效，拒绝写入');
}

/**
 * 清理过期租约：转为待核对（继续占用并发），返回清单交给 13 的核对流程；
 * 核对确定终态后用原 token 调用 releaseReconciledLease 释放。
 */
export async function expireStaleLeases(
  db: PrismaClient,
  limit = 500,
): Promise<{ invocationId: string; agentId: string; fencingToken: bigint }[]> {
  const rows = await db.$queryRaw<
    { invocation_id: string; agent_id: string; fencing_token: bigint }[]
  >`
    UPDATE service_leases SET status = 'EXPIRED_PENDING_RECONCILE'
    WHERE id IN (
      SELECT id FROM service_leases
      WHERE status = 'ACTIVE' AND expires_at <= clock_timestamp()
      ORDER BY expires_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING invocation_id, agent_id, fencing_token`;
  return rows.map((r) => ({
    invocationId: r.invocation_id,
    agentId: r.agent_id,
    fencingToken: r.fencing_token,
  }));
}

/** 当前占用（12 匹配与监控页使用）。 */
export async function leaseOccupancy(
  db: PrismaClient | Tx,
  agentId: string,
): Promise<{ current: number; pendingReconcile: number }> {
  const groups = await db.serviceLease.groupBy({
    by: ['status'],
    where: { agentId, status: { in: [...OCCUPYING] } },
    _count: { _all: true },
  });
  const of = (s: string) => groups.find((g) => g.status === s)?._count._all ?? 0;
  const pending = of('EXPIRED_PENDING_RECONCILE');
  return { current: of('ACTIVE') + pending, pendingReconcile: pending };
}

/** 批量占用：每个 Agent 的占用数（含待核对）与最近一次取得租约的时间（匹配并列时按它轮转）。 */
export async function leaseOccupancies(
  db: PrismaClient | Tx,
  agentIds: string[],
): Promise<Map<string, { current: number; lastAcquiredAt: Date | null }>> {
  const out = new Map<string, { current: number; lastAcquiredAt: Date | null }>();
  if (agentIds.length === 0) return out;
  for (const id of agentIds) out.set(id, { current: 0, lastAcquiredAt: null });
  const [occupied, last] = await Promise.all([
    db.serviceLease.groupBy({
      by: ['agentId'],
      where: { agentId: { in: agentIds }, status: { in: [...OCCUPYING] } },
      _count: { _all: true },
    }),
    db.serviceLease.groupBy({
      by: ['agentId'],
      where: { agentId: { in: agentIds } },
      _max: { acquiredAt: true },
    }),
  ]);
  for (const g of occupied) out.get(g.agentId)!.current = g._count._all;
  for (const g of last) out.get(g.agentId)!.lastAcquiredAt = g._max.acquiredAt;
  return out;
}
