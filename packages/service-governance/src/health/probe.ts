import type { Redis } from 'ioredis';
import {
  type FailureClass,
  type FailureCode,
  OutboundError,
  type SafeHttpClient,
} from '@agent-studio/agent-gateway';
import { type AgentHealthStatus, HEALTH_POLICY } from '@agent-studio/contracts';
import { Prisma, type PrismaClient } from '@agent-studio/database';
import { type CallStats, evaluateHealth } from './evaluate';

export interface HealthDeps {
  db: PrismaClient;
  client: SafeHttpClient;
  /** 真实调用结果的滑动窗口（短期数据，丢失只影响错误率判定） */
  redis: Redis;
}

const callsKey = (agentId: string, versionId: string) => `gov:calls:${agentId}:${versionId}`;
const CALLS_TTL_SECONDS = 3600;

/**
 * 找出到期需要探测的 Agent（10 REQ-001）：PUBLISHED/PAUSED 且有当前版本；新发布的 Agent 立即到期。
 * 只读取不认领：认领在探测任务里按到期时间做条件更新（claimProbe），入队失败时下一次扫描还能找到。
 */
export async function dueAgents(
  db: PrismaClient,
  limit = 100,
): Promise<{ agentId: string; due: Date }[]> {
  await db.$executeRaw`
    INSERT INTO agent_health_states (agent_id, agent_version_id, next_probe_at, updated_at)
    SELECT id, current_version_id, now(), now() FROM agents
    WHERE status IN ('PUBLISHED', 'PAUSED') AND current_version_id IS NOT NULL
    ON CONFLICT (agent_id) DO NOTHING`;
  const rows = await db.$queryRaw<{ agent_id: string; next_probe_at: Date }[]>`
    SELECT h.agent_id, h.next_probe_at FROM agent_health_states h
    JOIN agents a ON a.id = h.agent_id
    WHERE h.next_probe_at <= now()
      AND a.status IN ('PUBLISHED', 'PAUSED') AND a.current_version_id IS NOT NULL
    ORDER BY h.next_probe_at
    LIMIT ${limit}`;
  return rows.map((r) => ({ agentId: r.agent_id, due: r.next_probe_at }));
}

/**
 * 认领一个探测周期：仅当下次探测时间仍等于 `due` 时，把它推到 60 秒 ± 10% 之后，返回新的到期时间。
 * 同一周期的重复任务、处理完成后重放的任务都认领不到（返回 null），不会重复计入失败阈值。
 */
export async function claimProbe(
  db: PrismaClient,
  agentId: string,
  due: Date,
): Promise<Date | null> {
  const { intervalMs, jitterRatio } = HEALTH_POLICY;
  const rows = await db.$queryRaw<{ next_probe_at: Date }[]>`
    UPDATE agent_health_states
    SET next_probe_at = now() + make_interval(secs => ${intervalMs / 1000}::float8 * (1 + (random() * 2 - 1) * ${jitterRatio}::float8)),
        updated_at = now()
    WHERE agent_id = ${agentId}::uuid AND next_probe_at = ${due}
    RETURNING next_probe_at`;
  return rows[0]?.next_probe_at ?? null;
}

async function callStats(redis: Redis, agentId: string, versionId: string): Promise<CallStats> {
  const items = await redis.lrange(callsKey(agentId, versionId), 0, HEALTH_POLICY.callWindow - 1);
  return { total: items.length, errors: items.filter((x) => x === 'e').length };
}

/** 探测一次健康接口：200 且 `{status:"ok"}` 为成功（PRD §8.2），经受控出站、不带凭据。21 熔断冷却后的探测复用。 */
export async function probeHealthUrl(
  client: SafeHttpClient,
  healthUrl: string,
): Promise<{ ok: boolean; latencyMs: number; reason: string | null }> {
  const t0 = Date.now();
  try {
    const res = await client.request({
      method: 'GET',
      url: healthUrl,
      headers: { accept: 'application/json' },
      timeoutMs: HEALTH_POLICY.probeTimeoutMs,
      maxBytes: HEALTH_POLICY.probeMaxBytes,
    });
    const latencyMs = Date.now() - t0;
    if (res.status !== 200)
      return { ok: false, latencyMs, reason: `健康接口返回 HTTP ${res.status}` };
    let body: unknown;
    try {
      body = JSON.parse(res.body.toString('utf8'));
    } catch {
      return { ok: false, latencyMs, reason: '健康接口返回的不是 JSON' };
    }
    if ((body as { status?: unknown } | null)?.status !== 'ok')
      return { ok: false, latencyMs, reason: '健康接口未返回 {"status":"ok"}' };
    return { ok: true, latencyMs, reason: null };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      reason: err instanceof OutboundError ? err.message : '健康探测失败',
    };
  }
}

type Tx = Prisma.TransactionClient;

/**
 * 在行锁内按当前版本的探测历史与调用统计重新判定，并写回状态。
 * 先锁住 Agent 行并确认 `versionId` 仍是 PUBLISHED/PAUSED 的当前版本：发布新版本前发出、之后才返回的
 * 旧版本探测或调用结果只保留历史，不覆盖新版本的状态（返回 null）。
 */
async function evaluateAndStore(
  tx: Tx,
  redis: Redis,
  agentId: string,
  versionId: string,
): Promise<AgentHealthStatus | null> {
  const [agent] = await tx.$queryRaw<{ status: string; current_version_id: string | null }[]>`
    SELECT status, current_version_id FROM agents WHERE id = ${agentId}::uuid FOR SHARE`;
  if (
    !agent ||
    agent.current_version_id !== versionId ||
    !['PUBLISHED', 'PAUSED'].includes(agent.status)
  )
    return null;
  const [state] = await tx.$queryRaw<
    { status: AgentHealthStatus; agent_version_id: string | null }[]
  >`
    SELECT status, agent_version_id FROM agent_health_states WHERE agent_id = ${agentId}::uuid FOR UPDATE`;
  // 发布了新版本：健康从 UNKNOWN 重新开始，只看新版本的探测
  const current: AgentHealthStatus =
    state && state.agent_version_id === versionId ? state.status : 'UNKNOWN';
  const recent = await tx.agentHealthCheck.findMany({
    where: { agentId, agentVersionId: versionId },
    orderBy: [{ observedAt: 'desc' }, { id: 'desc' }],
    take: HEALTH_POLICY.degradedWindow + HEALTH_POLICY.offlineAfterFailures,
    select: { ok: true },
  });
  const next = evaluateHealth(
    recent.map((c) => c.ok),
    await callStats(redis, agentId, versionId),
    current,
  );
  const changed = !state || next.status !== state.status || state.agent_version_id !== versionId;
  await tx.agentHealthState.upsert({
    where: { agentId },
    create: { agentId, agentVersionId: versionId, status: next.status, reason: next.reason },
    update: {
      agentVersionId: versionId,
      status: next.status,
      // 状态保持不变时沿用原因（例如仍处于 OFFLINE）；状态变化时更新原因与变化时间
      ...(next.reason !== null ? { reason: next.reason } : changed ? { reason: null } : {}),
      ...(changed ? { changedAt: new Date() } : {}),
    },
  });
  return next.status;
}

export interface ProbeResult {
  ok: boolean;
  /** 探测后的健康状态；探测期间版本已更换时为 null（只记录历史） */
  status: AgentHealthStatus | null;
  latencyMs: number;
  reason: string | null;
}

/** 探测一个 Agent 的当前版本并更新健康状态；Agent 不再 PUBLISHED/PAUSED 时跳过（返回 null）。 */
export async function probeAgent(deps: HealthDeps, agentId: string): Promise<ProbeResult | null> {
  const agent = await deps.db.agent.findUnique({
    where: { id: agentId },
    select: {
      status: true,
      currentVersion: { select: { id: true, endpoint: { select: { healthUrl: true } } } },
    },
  });
  const version = agent?.currentVersion;
  if (!agent || !['PUBLISHED', 'PAUSED'].includes(agent.status) || !version?.endpoint) return null;
  const r = await probeHealthUrl(deps.client, version.endpoint.healthUrl);
  const status = await deps.db.$transaction(async (tx) => {
    const created = await tx.agentHealthCheck.create({
      data: {
        agentId,
        agentVersionId: version.id,
        ok: r.ok,
        status: 'UNKNOWN',
        latencyMs: r.latencyMs,
        reason: r.reason,
      },
    });
    const s = await evaluateAndStore(tx, deps.redis, agentId, version.id);
    if (s) await tx.agentHealthCheck.update({ where: { id: created.id }, data: { status: s } });
    return s;
  });
  return { ...r, status };
}

export type InvocationOutcomeKind = 'success' | 'error' | 'ignored';

/**
 * 真实调用结果对健康的意义（13 在调用终态时调用）：服务方原因的失败计为 error；
 * 输入被拒、冲突、调用方取消、平台侧拒绝（未授权、凭据不可用、出站被拦截）不计入。
 */
export function outcomeKindOfFailure(f: {
  class: FailureClass;
  code: FailureCode;
}): InvocationOutcomeKind {
  const ignored: FailureCode[] = [
    'CONSENT_REQUIRED',
    'INPUT_INVALID',
    'CREDENTIAL_UNAVAILABLE',
    'OUTBOUND_BLOCKED',
    'AGENT_INPUT_REJECTED',
    'IDEMPOTENCY_CONFLICT',
    'INVOCATION_ABORTED',
    'AGENT_TASK_CANCELLED',
  ];
  return ignored.includes(f.code) || f.class === 'CONFLICT' ? 'ignored' : 'error';
}

/**
 * 记录真实调用结果（PRD FR-10：健康 200 不等于具备生成能力），并立即重新判定当前状态。
 * 按调用锁定的版本统计：旧版本的迟到结果不影响新版本。
 */
export async function reportInvocationOutcome(
  deps: Pick<HealthDeps, 'db' | 'redis'>,
  report: { agentId: string; agentVersionId: string; kind: InvocationOutcomeKind },
): Promise<AgentHealthStatus | null> {
  const { agentId, agentVersionId, kind } = report;
  if (kind === 'ignored') return null;
  const key = callsKey(agentId, agentVersionId);
  await deps.redis
    .multi()
    .lpush(key, kind === 'success' ? 's' : 'e')
    .ltrim(key, 0, HEALTH_POLICY.callWindow - 1)
    .expire(key, CALLS_TTL_SECONDS)
    .exec();
  return deps.db.$transaction((tx) => evaluateAndStore(tx, deps.redis, agentId, agentVersionId));
}

/** 删除超过保留期的原始探测记录（requirements 待确认项 3：7 天）。 */
export async function pruneHealthChecks(db: PrismaClient, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - HEALTH_POLICY.checkRetentionDays * 86_400_000);
  const r = await db.agentHealthCheck.deleteMany({ where: { observedAt: { lt: before } } });
  return r.count;
}
