import type { SafeHttpClient } from '@agent-studio/agent-gateway';
import {
  BREAKER_LIMITS,
  type BreakerState,
  outcomeKindOf,
} from '@agent-studio/contracts';
import { type Db, type Prisma, type PrismaClient, runs } from '@agent-studio/database';
import { probeHealthUrl } from '../health/probe';

/**
 * 21 熔断器（REQ-001，D-08）。状态只存数据库（不依赖 Redis）：
 * - 调用终态与 `agent_call_outcomes` 同事务写入（recordCallOutcome），同时投递一次 agent-breaker 评估；
 * - 评估（evaluateBreaker）在熔断行锁内进行：CLOSED 按连续失败与窗口错误率判定是否 OPEN；
 *   HALF_OPEN 按探测调用的结果 → CLOSED，或 → OPEN 并加倍冷却；
 * - 冷却到期由恢复器做健康探测（probeBreaker）：成功 → HALF_OPEN（允许 1 个真实调用），失败 → OPEN 并加倍冷却；
 * - 派发在发出调用前认领（claimBreaker）：OPEN 不发出；HALF_OPEN 只放行占到探测资格的那一个调用。
 * 每次状态变化写 `agent_breaker_events`（原因与指标快照）。
 */

type Limits = typeof BREAKER_LIMITS;

export interface BreakerSamples {
  /** 最近一次恢复之后的计入结果（新→旧），至多 STREAK_SCAN 条 */
  recent: ('SUCCESS' | 'FAILURE')[];
  /** 窗口内（且在最近一次恢复之后）的计入样本数与失败数 */
  windowTotal: number;
  windowFailures: number;
}

export interface TripDecision {
  trip: boolean;
  reason: string | null;
  snapshot: {
    consecutiveFailures: number;
    windowSamples: number;
    windowFailures: number;
    errorRate: number | null;
  };
}

/** 是否熔断（纯函数）：连续失败达到阈值，或窗口样本足够且错误率达到阈值。 */
export function shouldTrip(s: BreakerSamples, limits: Limits = BREAKER_LIMITS): TripDecision {
  // 取恢复以来最长的连续失败段（不只看最新一段）：评估是异步的，达到阈值后、评估前又有成功调用时
  // 仍要按已达到的连续失败熔断（CR21 M-03）
  let consecutive = 0;
  let streak = 0;
  for (const k of s.recent) {
    streak = k === 'FAILURE' ? streak + 1 : 0;
    consecutive = Math.max(consecutive, streak);
  }
  const rate = s.windowTotal > 0 ? s.windowFailures / s.windowTotal : null;
  const snapshot = {
    consecutiveFailures: consecutive,
    windowSamples: s.windowTotal,
    windowFailures: s.windowFailures,
    errorRate: rate === null ? null : Math.round(rate * 1000) / 1000,
  };
  if (consecutive >= limits.consecutiveFailures)
    return { trip: true, reason: `连续 ${consecutive} 次调用失败`, snapshot };
  if (s.windowTotal >= limits.minSamples && rate !== null && rate >= limits.errorRate)
    return {
      trip: true,
      reason: `近 ${Math.round(limits.windowMs / 60_000)} 分钟错误率 ${Math.round(rate * 100)}%（${s.windowTotal} 次中 ${s.windowFailures} 次失败）`,
      snapshot,
    };
  return { trip: false, reason: null, snapshot };
}

/** 评估时回看的计入结果条数上限（找最长连续失败段） */
const STREAK_SCAN = 200;

/** 半开探测失败后的下一次冷却：翻倍，不超过上限。 */
export const nextCooldownMs = (current: number, limits: Limits = BREAKER_LIMITS) =>
  Math.min(Math.max(current, limits.cooldownMs) * 2, limits.maxCooldownMs);

interface BreakerRow {
  state: BreakerState;
  cooldownMs: number;
  openUntil: Date | null;
  probeInvocationId: string | null;
  closedAt: Date;
}

async function lockBreaker(tx: Db, agentId: string): Promise<BreakerRow | null> {
  const rows = await tx.$queryRaw<BreakerRow[]>`
    SELECT state::text AS state, cooldown_ms AS "cooldownMs", open_until AS "openUntil",
           probe_invocation_id AS "probeInvocationId", closed_at AS "closedAt"
    FROM agent_breakers WHERE agent_id = ${agentId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

async function ensureBreaker(tx: Db, agentId: string): Promise<BreakerRow | null> {
  // Agent 已删除时不建行（外键），返回 null。首次建行时 closed_at 取最早时刻：
  // 行在第一次评估时才创建，此前已写入的结果都要计入（否则建行前的失败会被忽略）
  await tx.$executeRaw`
    INSERT INTO agent_breakers (agent_id, closed_at, updated_at)
    SELECT id, to_timestamp(0), clock_timestamp() FROM agents WHERE id = ${agentId}::uuid
    ON CONFLICT (agent_id) DO NOTHING`;
  return lockBreaker(tx, agentId);
}

async function moveTo(
  tx: Db,
  agentId: string,
  from: BreakerState,
  to: BreakerState,
  data: Prisma.AgentBreakerUpdateInput,
  reason: string,
  snapshot: Record<string, unknown> = {},
) {
  await tx.agentBreaker.update({ where: { agentId }, data: { state: to, reason, ...data } });
  await tx.agentBreakerEvent.create({
    data: {
      agentId,
      fromState: from,
      toState: to,
      reason,
      snapshot: snapshot as Prisma.InputJsonValue,
    },
  });
}

/** 记录调用终态对熔断的意义：实现在 database（runs.transition 转为终态时自动调用，CR21 S-05） */
export const recordCallOutcome = runs.recordCallOutcome;

/** 评估一次（agent-breaker 任务与恢复器调用）。返回评估后的状态；Agent 不存在返回 null。 */
export async function evaluateBreaker(
  db: PrismaClient,
  agentId: string,
  limits: Limits = BREAKER_LIMITS,
): Promise<BreakerState | null> {
  return db.$transaction(async (tx) => {
    const b = await ensureBreaker(tx, agentId);
    if (!b) return null;
    const now = new Date();
    if (b.state === 'CLOSED') {
      const counted = { agentId, kind: { in: ['SUCCESS', 'FAILURE'] } };
      const since = new Date(Math.max(b.closedAt.getTime(), now.getTime() - limits.windowMs));
      // 事务内顺序查询（同一连接不并发）
      const recent = await tx.agentCallOutcome.findMany({
        where: { ...counted, observedAt: { gt: b.closedAt } },
        orderBy: [{ observedAt: 'desc' }, { invocationId: 'desc' }],
        take: STREAK_SCAN,
        select: { kind: true },
      });
      const windowTotal = await tx.agentCallOutcome.count({
        where: { ...counted, observedAt: { gt: since } },
      });
      const windowFailures = await tx.agentCallOutcome.count({
        where: { agentId, kind: 'FAILURE', observedAt: { gt: since } },
      });
      const d = shouldTrip(
        {
          recent: recent.map((r) => r.kind as 'SUCCESS' | 'FAILURE'),
          windowTotal,
          windowFailures,
        },
        limits,
      );
      if (!d.trip) return 'CLOSED';
      await moveTo(
        tx,
        agentId,
        'CLOSED',
        'OPEN',
        {
          cooldownMs: limits.cooldownMs,
          openUntil: new Date(now.getTime() + limits.cooldownMs),
          probeInvocationId: null,
        },
        d.reason!,
        { ...d.snapshot, cooldownMs: limits.cooldownMs },
      );
      return 'OPEN';
    }
    if (b.state === 'HALF_OPEN' && b.probeInvocationId) {
      let outcome = await tx.agentCallOutcome.findUnique({
        where: { invocationId: b.probeInvocationId },
        select: { kind: true, code: true },
      });
      // 探测调用已到终态却没有结果记录（历史数据或批量路径漏记）：按调用的终态补记，避免探测资格被永久占用（CR21 S-05）
      if (!outcome) {
        const ended = await tx.agentInvocation.findUnique({
          where: { id: b.probeInvocationId },
          select: { status: true, errorCode: true },
        });
        if (ended && ['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(ended.status)) {
          const status = ended.status as 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
          const kind = outcomeKindOf(status, ended.errorCode);
          await tx.agentCallOutcome.createMany({
            data: [
              {
                invocationId: b.probeInvocationId,
                agentId,
                kind,
                code: ended.errorCode,
                observedAt: now,
              },
            ],
            skipDuplicates: true,
          });
          outcome = { kind, code: ended.errorCode };
        }
      }
      if (outcome?.kind === 'SUCCESS') {
        await moveTo(
          tx,
          agentId,
          'HALF_OPEN',
          'CLOSED',
          { cooldownMs: limits.cooldownMs, openUntil: null, probeInvocationId: null, closedAt: now },
          '半开探测调用成功，恢复',
          { probeInvocationId: b.probeInvocationId },
        );
        return 'CLOSED';
      }
      if (outcome?.kind === 'FAILURE') {
        const cooldownMs = nextCooldownMs(b.cooldownMs, limits);
        await moveTo(
          tx,
          agentId,
          'HALF_OPEN',
          'OPEN',
          { cooldownMs, openUntil: new Date(now.getTime() + cooldownMs), probeInvocationId: null },
          `半开探测调用失败（${outcome.code ?? '结果不明'}），冷却加倍`,
          { probeInvocationId: b.probeInvocationId, cooldownMs },
        );
        return 'OPEN';
      }
      // 探测调用结束但不计入（例如输入被拒）、被取消或已不存在：释放探测资格，下一个调用再探测
      const inv = await tx.agentInvocation.findUnique({
        where: { id: b.probeInvocationId },
        select: { status: true },
      });
      if (outcome?.kind === 'IGNORED' || !inv || inv.status === 'CANCELLED')
        await tx.agentBreaker.update({ where: { agentId }, data: { probeInvocationId: null } });
    }
    return b.state;
  });
}

/**
 * 派发前认领（与发出调用的判断在同一时刻）：CLOSED 或没有熔断记录放行；OPEN 拒绝；
 * HALF_OPEN 时第一个调用占到探测资格（同一调用的重试仍放行），其余拒绝。
 */
export async function claimBreaker(
  db: PrismaClient,
  agentId: string,
  invocationId: string,
): Promise<'ok' | 'open'> {
  return db.$transaction(async (tx) => {
    const b = await lockBreaker(tx, agentId);
    if (!b || b.state === 'CLOSED') return 'ok';
    if (b.state === 'OPEN') return 'open';
    if (b.probeInvocationId === invocationId) return 'ok';
    if (b.probeInvocationId !== null) return 'open';
    await tx.agentBreaker.update({ where: { agentId }, data: { probeInvocationId: invocationId } });
    return 'ok';
  });
}

/** 冷却已到期、等待健康探测的熔断（恢复器扫描）。 */
export async function dueBreakerProbes(db: PrismaClient, limit = 50): Promise<string[]> {
  const rows = await db.agentBreaker.findMany({
    where: { state: 'OPEN', openUntil: { lte: new Date() } },
    orderBy: { openUntil: 'asc' },
    take: limit,
    select: { agentId: true },
  });
  return rows.map((r) => r.agentId);
}

/** 占着探测资格的半开熔断（恢复器补做评估：探测调用被取消、或评估任务丢失时释放资格或推进状态）。 */
export async function halfOpenWithProbe(db: PrismaClient, limit = 50): Promise<string[]> {
  const rows = await db.agentBreaker.findMany({
    where: { state: 'HALF_OPEN', probeInvocationId: { not: null } },
    take: limit,
    select: { agentId: true },
  });
  return rows.map((r) => r.agentId);
}

/**
 * 冷却到期后的健康探测：成功 → HALF_OPEN（放行 1 个真实调用），失败 → OPEN 并加倍冷却。
 * 探测在事务外进行；写回时在行锁内复核仍是 OPEN 且已到期（并发的重复探测只有一次生效）。
 */
export async function probeBreaker(
  deps: { db: PrismaClient; client: SafeHttpClient },
  agentId: string,
  limits: Limits = BREAKER_LIMITS,
): Promise<BreakerState | null> {
  const agent = await deps.db.agent.findUnique({
    where: { id: agentId },
    select: { currentVersion: { select: { endpoint: { select: { healthUrl: true } } } } },
  });
  const healthUrl = agent?.currentVersion?.endpoint?.healthUrl;
  const r = healthUrl
    ? await probeHealthUrl(deps.client, healthUrl)
    : { ok: false, latencyMs: 0, reason: '服务没有可探测的健康接口' };
  return deps.db.$transaction(async (tx) => {
    const b = await lockBreaker(tx, agentId);
    if (!b || b.state !== 'OPEN' || !b.openUntil || b.openUntil.getTime() > Date.now())
      return b?.state ?? null;
    if (r.ok) {
      await moveTo(
        tx,
        agentId,
        'OPEN',
        'HALF_OPEN',
        { openUntil: null, probeInvocationId: null },
        '冷却结束，健康探测成功，放行 1 个探测调用',
        { latencyMs: r.latencyMs },
      );
      return 'HALF_OPEN';
    }
    const cooldownMs = nextCooldownMs(b.cooldownMs, limits);
    await moveTo(
      tx,
      agentId,
      'OPEN',
      'OPEN',
      { cooldownMs, openUntil: new Date(Date.now() + cooldownMs) },
      `冷却结束，健康探测失败（${r.reason ?? '未知原因'}），冷却加倍`,
      { latencyMs: r.latencyMs, cooldownMs },
    );
    return 'OPEN';
  });
}

/** 熔断中（不分配新调用）的 Agent：OPEN，或 HALF_OPEN 且探测资格已被占用。 */
export async function circuitOpenAgents(db: Db, agentIds: string[]): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const rows = await db.agentBreaker.findMany({
    where: {
      agentId: { in: agentIds },
      OR: [{ state: 'OPEN' }, { state: 'HALF_OPEN', probeInvocationId: { not: null } }],
    },
    select: { agentId: true },
  });
  return new Set(rows.map((r) => r.agentId));
}
