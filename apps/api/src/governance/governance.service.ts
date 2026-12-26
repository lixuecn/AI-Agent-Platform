import { Injectable } from '@nestjs/common';
import {
  type AgentMonitorQuery,
  BREAKER_LIMITS,
  type AgentMonitorView,
  MONITOR_DEFAULT_RANGE_MS,
  MONITOR_MAX_CHECKS,
  MONITOR_MAX_RANGE_MS,
} from '@agent-studio/contracts';
import {
  concurrencyLimit,
  leaseOccupancy,
  metricsHourly,
  metricsSummary,
} from '@agent-studio/service-governance';
import type { AuthUser } from '../auth/auth.types.js';
import { assertAccessible } from '../auth/ownership.js';
import { PrismaService } from '../infra/prisma.service.js';

/**
 * 开发者服务监控（10 REQ-004）：健康状态与历史、当前并发、调用指标（DES-003）。
 * 调用记录见 InvocationsQueryService。
 */
@Injectable()
export class GovernanceService {
  constructor(private readonly prisma: PrismaService) {}

  private get db() {
    return this.prisma.client;
  }

  async monitor(
    user: Pick<AuthUser, 'id' | 'roles'>,
    agentId: string,
    q: AgentMonitorQuery,
  ): Promise<AgentMonitorView> {
    const agent = await this.db.agent.findUnique({
      where: { id: agentId },
      select: { id: true, developerId: true, currentVersionId: true },
    });
    // 只有所有者可以查看（他人 404，不暴露存在性）
    const owned = assertAccessible(agent ? { ...agent, ownerId: agent.developerId } : null, user);
    const to = q.to ? new Date(q.to) : new Date();
    const from = new Date(
      Math.max(
        q.from ? Date.parse(q.from) : to.getTime() - MONITOR_DEFAULT_RANGE_MS,
        to.getTime() - MONITOR_MAX_RANGE_MS,
      ),
    );
    const [state, checks, occupancy, limit, metrics, hourly, breaker, breakerEvents] =
      await Promise.all([
      this.db.agentHealthState.findUnique({ where: { agentId: owned.id } }),
      this.db.agentHealthCheck.findMany({
        where: { agentId: owned.id, observedAt: { gte: from, lte: to } },
        orderBy: [{ observedAt: 'desc' }, { id: 'desc' }],
        take: MONITOR_MAX_CHECKS + 1,
      }),
      leaseOccupancy(this.db, owned.id),
      owned.currentVersionId ? concurrencyLimit(this.db, owned.id) : Promise.resolve(null),
      metricsSummary(this.db, owned.id, from, to),
      metricsHourly(this.db, owned.id, from, to),
      this.db.agentBreaker.findUnique({ where: { agentId: owned.id } }),
      this.db.agentBreakerEvent.findMany({
        where: { agentId: owned.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 20,
      }),
    ]);
    const checksTruncated = checks.length > MONITOR_MAX_CHECKS;
    if (checksTruncated) checks.length = MONITOR_MAX_CHECKS;
    const versionIds = [...new Set(checks.map((c) => c.agentVersionId))];
    const versions = versionIds.length
      ? await this.db.agentVersion.findMany({
          where: { id: { in: versionIds } },
          select: { id: true, version: true },
        })
      : [];
    const versionOf = new Map(versions.map((v) => [v.id, v.version]));
    const current = state && state.agentVersionId === owned.currentVersionId ? state : null;
    return {
      health: {
        status: current?.status ?? 'UNKNOWN',
        reason: current?.reason ?? null,
        changedAt: current?.changedAt.toISOString() ?? null,
        nextProbeAt: owned.currentVersionId && state ? state.nextProbeAt.toISOString() : null,
      },
      checks: checks.map((c) => ({
        observedAt: c.observedAt.toISOString(),
        ok: c.ok,
        status: c.status,
        latencyMs: c.latencyMs,
        reason: c.reason,
        version: versionOf.get(c.agentVersionId) ?? null,
      })),
      checksTruncated,
      concurrency: { ...occupancy, limit },
      metrics,
      hourly,
      breaker: {
        state: breaker?.state ?? 'CLOSED',
        reason: breaker?.reason ?? null,
        openUntil: breaker?.openUntil?.toISOString() ?? null,
        cooldownMs: breaker?.cooldownMs ?? BREAKER_LIMITS.cooldownMs,
        events: breakerEvents.map((e) => ({
          fromState: e.fromState,
          toState: e.toState,
          reason: e.reason,
          snapshot: (e.snapshot ?? {}) as Record<string, unknown>,
          createdAt: e.createdAt.toISOString(),
        })),
      },
    };
  }
}
