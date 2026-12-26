import { Injectable, Logger } from '@nestjs/common';
import {
  type AdminHealthRow,
  type AdminInvocationOutcome,
  type AdminInvocationView,
  type AdminNodeView,
  type AdminReconciliationView,
  type AdminRunDetail,
  type AdminRunQuery,
  type AdminRunSummary,
  type CursorPage,
  ErrorCode,
  type ReconcileInput,
  type RunStatus,
  runChannel,
} from '@agent-studio/contracts';
import { type Prisma, reconciliations } from '@agent-studio/database';
import {
  leaseOccupancies,
  metricsSummary,
  platformOutcomeInvocationIds,
} from '@agent-studio/service-governance';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RedisService } from '../infra/redis.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { afterCursor, decodeCursor, pageOf } from './cursor.js';

const DAY_MS = 24 * 60 * 60_000;
/** 详情中返回的最近事件条数 */
const DETAIL_EVENTS = 200;
const HEALTH_ORDER = { OFFLINE: 0, DEGRADED: 1, UNKNOWN: 2, HEALTHY: 3 } as const;
type Health = keyof typeof HEALTH_ORDER;

const SUMMARY_INCLUDE = {
  job: { select: { title: true, ownerId: true, owner: { select: { email: true } } } },
  hold: { select: { amount: true } },
  assignments: {
    orderBy: { createdAt: 'asc' },
    select: { agentVersion: { select: { agent: { select: { name: true } } } } },
  },
} as const satisfies Prisma.RunInclude;
type SummaryRow = Prisma.RunGetPayload<{ include: typeof SUMMARY_INCLUDE }>;

const INVOCATION_INCLUDE = {
  agentVersion: { select: { version: true, agent: { select: { name: true } } } },
  attempts: { orderBy: { attemptNo: 'asc' } },
  reconciliations: { orderBy: { createdAt: 'desc' }, take: 1 },
  nodeRun: { select: { runId: true, run: { select: { jobId: true } } } },
  // 21：被故障切换取代的历史调用不再挂在节点上，通过原节点关联
  replacedNodeRun: { select: { runId: true, run: { select: { jobId: true } } } },
} as const satisfies Prisma.AgentInvocationInclude;
type InvocationRow = Prisma.AgentInvocationGetPayload<{ include: typeof INVOCATION_INCLUDE }>;

function toSummary(r: SummaryRow): AdminRunSummary {
  return {
    id: r.id,
    jobId: r.jobId,
    jobTitle: r.job.title,
    ownerId: r.job.ownerId,
    ownerEmail: r.job.owner.email,
    status: r.status as RunStatus,
    agentNames: [...new Set(r.assignments.map((a) => a.agentVersion.agent.name))],
    holdCredits: r.hold.amount,
    errorCode: r.errorCode,
    createdAt: r.createdAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

export function toReconciliationView(
  r: InvocationRow['reconciliations'][number],
): AdminReconciliationView {
  return {
    id: r.id,
    resolution: r.resolution as AdminReconciliationView['resolution'],
    status: r.status as AdminReconciliationView['status'],
    evidence: r.evidence,
    rejectReason: r.rejectReason,
    actorId: r.actorId,
    createdAt: r.createdAt.toISOString(),
    appliedAt: r.finishedAt?.toISOString() ?? null,
  };
}

/** 调用摘要（白名单）：不含输入、输出、外部原始响应；尝试只给状态码、错误类别/码、耗时 */
function toInvocationView(i: InvocationRow): AdminInvocationView {
  const rec = i.reconciliations[0];
  // 数据库约束保证调用要么挂在当前节点、要么记有被取代前的节点
  const node = (i.nodeRun ?? i.replacedNodeRun)!;
  return {
    id: i.id,
    runId: node.runId,
    jobId: node.run.jobId,
    status: i.status,
    agentId: i.agentId,
    agentName: i.agentVersion.agent.name,
    version: String(i.agentVersion.version),
    externalTaskId: i.externalTaskId,
    attemptCount: i.attemptCount,
    errorCode: i.errorCode,
    errorMessage: i.errorMessage,
    createdAt: i.createdAt.toISOString(),
    finishedAt: i.finishedAt?.toISOString() ?? null,
    attempts: i.attempts.map((a) => ({
      attemptNo: a.attemptNo,
      statusCode: a.statusCode,
      errorClass: a.errorClass,
      errorCode: a.errorCode,
      latencyMs: a.latencyMs,
      startedAt: a.startedAt.toISOString(),
    })),
    reconciliation: rec ? toReconciliationView(rec) : null,
  };
}

/** 18 DES-003：执行查询、受控取消、未知结果核对与健康总览。 */
@Injectable()
export class AdminRunsService {
  private readonly logger = new Logger(AdminRunsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
  ) {}

  async list(q: AdminRunQuery): Promise<CursorPage<AdminRunSummary>> {
    const cursor = decodeCursor(q.cursor);
    const and: Prisma.RunWhereInput[] = [];
    if (q.id)
      and.push({
        OR: [
          { id: q.id },
          { jobId: q.id },
          { nodeRuns: { some: { invocation: { id: q.id } } } },
          { nodeRuns: { some: { replacedInvocations: { some: { id: q.id } } } } },
        ],
      });
    if (q.userId) and.push({ job: { ownerId: q.userId } });
    if (q.agentId) and.push({ assignments: { some: { agentId: q.agentId } } });
    if (q.status) and.push({ status: q.status });
    if (q.from || q.to)
      and.push({
        createdAt: {
          ...(q.from ? { gte: new Date(q.from) } : {}),
          ...(q.to ? { lte: new Date(q.to) } : {}),
        },
      });
    if (cursor) and.push(afterCursor(cursor));
    const rows = await this.prisma.client.run.findMany({
      where: { AND: and },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      include: SUMMARY_INCLUDE,
    });
    return pageOf(rows, q.limit, toSummary);
  }

  async detail(id: string): Promise<AdminRunDetail> {
    const db = this.prisma.client;
    const r = await db.run.findUnique({
      where: { id },
      include: {
        ...SUMMARY_INCLUDE,
        job: {
          select: { title: true, ownerId: true, status: true, owner: { select: { email: true } } },
        },
        hold: { select: { amount: true, status: true, consumed: true } },
        nodeRuns: {
          orderBy: { createdAt: 'asc' },
          include: {
            assignment: {
              select: {
                quoteItem: { select: { serviceCredits: true } },
                agentVersion: { select: { agent: { select: { name: true } } } },
              },
            },
            invocation: { include: INVOCATION_INCLUDE },
            replacedInvocations: { include: INVOCATION_INCLUDE, orderBy: { createdAt: 'asc' } },
          },
        },
        events: { orderBy: { seq: 'desc' }, take: DETAIL_EVENTS },
      },
    });
    if (!r) throw new AppException(ErrorCode.NOT_FOUND, '执行不存在');
    const nodes: AdminNodeView[] = r.nodeRuns.map((n) => ({
      id: n.id,
      nodeKey: n.nodeKey,
      status: n.status,
      agentName: n.assignment.agentVersion.agent.name,
      quotedCredits: n.assignment.quoteItem.serviceCredits,
      errorCode: n.errorCode,
      invocation: n.invocation ? toInvocationView(n.invocation) : null,
      replacedInvocations: n.replacedInvocations.map(toInvocationView),
    }));
    return {
      ...toSummary(r),
      jobStatus: r.job.status,
      hold: { status: r.hold.status, amount: r.hold.amount, consumed: r.hold.consumed },
      nodes,
      events: r.events.reverse().map((e) => {
        const p = (e.payload ?? {}) as { message?: string; errorCode?: string };
        return {
          seq: e.seq,
          type: e.type,
          at: e.createdAt.toISOString(),
          summary: p.message ?? p.errorCode ?? null,
        };
      }),
    };
  }

  async invocations(q: {
    status?: 'UNKNOWN' | 'FAILED' | 'SUCCEEDED';
    outcome?: AdminInvocationOutcome;
    from?: string;
    to?: string;
    id?: string;
    cursor?: string;
    limit: number;
  }): Promise<CursorPage<AdminInvocationView>> {
    const cursor = decodeCursor(q.cursor);
    if (q.outcome) {
      // 与工作台计数同一分类（CR 第二批 I-01）：分类在 10 的派生 SQL 中完成，这里按 ID 读取详情并保持顺序
      const ids = await platformOutcomeInvocationIds(this.prisma.client, {
        outcome: q.outcome,
        from: q.from ? new Date(q.from) : undefined,
        to: q.to ? new Date(q.to) : undefined,
        after: cursor ? { createdAt: new Date(cursor.t), id: cursor.id } : undefined,
        limit: q.limit + 1,
      });
      const found = await this.prisma.client.agentInvocation.findMany({
        where: { id: { in: ids } },
        include: INVOCATION_INCLUDE,
      });
      const byId = new Map(found.map((r) => [r.id, r]));
      const rows = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
      return pageOf(rows, q.limit, toInvocationView);
    }
    const and: Prisma.AgentInvocationWhereInput[] = [];
    if (q.id) and.push({ id: q.id });
    if (q.status) and.push({ status: q.status });
    if (q.from || q.to)
      and.push({
        createdAt: {
          ...(q.from ? { gte: new Date(q.from) } : {}),
          ...(q.to ? { lte: new Date(q.to) } : {}),
        },
      });
    if (cursor) and.push(afterCursor(cursor));
    const rows = await this.prisma.client.agentInvocation.findMany({
      where: { AND: and },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      include: INVOCATION_INCLUDE,
    });
    return pageOf(rows, q.limit, toInvocationView);
  }

  /** 受控取消：13 取消流程（管理员跳过“本人任务”检查，状态规则相同） */
  cancel(user: AuthUser, runId: string, reason: string) {
    return this.jobs.cancel(user, runId, {
      admin: {
        record: (tx, from, to) =>
          this.audit.record(
            {
              actorId: user.id,
              action: 'run.cancel',
              resourceType: 'run',
              resourceId: runId,
              metadata: { reason, from, to },
            },
            tx,
          ),
      },
    });
  }

  /** 未知结果核对：领域审计（含证据）与核对记录同一事务写入 */
  async reconcile(
    user: AuthUser,
    invocationId: string,
    body: ReconcileInput,
  ): Promise<AdminReconciliationView> {
    const { reconciliation: rec, runId } = await this.prisma.client.$transaction(
      async (tx) => {
        const r = await reconciliations.requestReconcile(tx, {
          invocationId,
          resolution: body.resolution,
          evidence: body.evidence,
          reason: body.reason,
          externalTaskId: body.externalTaskId ?? null,
          actorId: user.id,
        });
        await this.audit.record(
          {
            actorId: user.id,
            action: 'invocation.reconcile',
            resourceType: 'agent_invocation',
            resourceId: invocationId,
            metadata: {
              reconciliationId: r.reconciliation.id,
              resolution: body.resolution,
              status: r.reconciliation.status,
              evidence: body.evidence,
              externalTaskId: r.reconciliation.externalTaskId,
              reason: body.reason,
            },
          },
          tx,
        );
        return r;
      },
      { maxWait: 5_000, timeout: 20_000 },
    );
    await this.notify(runId);
    return toReconciliationView(rec);
  }

  async health(q: { status?: Health }): Promise<AdminHealthRow[]> {
    const db = this.prisma.client;
    const where: Prisma.AgentWhereInput = { currentVersionId: { not: null } };
    if (q.status === 'UNKNOWN')
      where.OR = [{ healthState: { is: null } }, { healthState: { status: 'UNKNOWN' } }];
    else if (q.status) where.healthState = { status: q.status };
    const agents = await db.agent.findMany({
      where,
      select: {
        id: true,
        name: true,
        developerId: true,
        healthState: { select: { status: true, reason: true } },
      },
      orderBy: { id: 'asc' },
    });
    const ids = agents.map((a) => a.id);
    if (ids.length === 0) return [];
    const now = Date.now();
    const [probes, leases, metrics] = await Promise.all([
      db.$queryRaw<{ agent_id: string; observed_at: Date; ok: boolean }[]>`
        SELECT DISTINCT ON (agent_id) agent_id::text, observed_at, ok
        FROM agent_health_checks WHERE agent_id = ANY(${ids}::uuid[])
        ORDER BY agent_id, observed_at DESC`,
      leaseOccupancies(db, ids),
      Promise.all(ids.map((id) => metricsSummary(db, id, new Date(now - DAY_MS), new Date(now)))),
    ]);
    const probe = new Map(probes.map((p) => [p.agent_id.toLowerCase(), p]));
    const rows: AdminHealthRow[] = agents.map((a, i) => {
      const m = metrics[i]!;
      const p = probe.get(a.id.toLowerCase());
      return {
        agentId: a.id,
        name: a.name,
        developerId: a.developerId,
        status: (a.healthState?.status ?? 'UNKNOWN') as Health,
        reason: a.healthState?.reason ?? null,
        lastProbeAt: p?.observed_at.toISOString() ?? null,
        lastProbeOk: p?.ok ?? null,
        // 10 口径：确定失败（含超时）与结果不明各占已外发调用的比例；没有调用为 null
        errorRate: m.total > 0 ? (m.failed + m.timedOut) / m.total : null,
        unknownRate: m.total > 0 ? m.unknown / m.total : null,
        samples: m.total,
        activeLeases: leases.get(a.id)?.current ?? 0,
      };
    });
    return rows.sort(
      (x, y) => HEALTH_ORDER[x.status] - HEALTH_ORDER[y.status] || x.name.localeCompare(y.name),
    );
  }

  private async notify(runId: string): Promise<void> {
    try {
      const run = await this.prisma.client.run.findUnique({
        where: { id: runId },
        select: { lastEventSeq: true },
      });
      if (run) await this.redis.client.publish(runChannel(runId), String(run.lastEventSeq));
    } catch (e) {
      this.logger.warn({ err: e, runId }, 'run 事件通知发布失败');
    }
  }
}
