import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  ADMIN_ALERT_DAYS,
  ADMIN_ALERT_LIMIT,
  ADMIN_ALERT_KINDS,
  type AdminAlert,
  type AdminAlertKind,
  type AdminAuditEntry,
  type AdminCaseView,
  type AdminManualQueue,
  type AdminReconcileDiff,
  type AdminReportGroup,
  type CursorPage,
  ErrorCode,
  type ManualReviewAction,
  QueueName,
  type RunStatus,
} from '@agent-studio/contracts';
import { acceptance, credits, Prisma, rewards } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RedisService } from '../infra/redis.service.js';
import { AcceptanceService } from '../reviews/acceptance.service.js';
import { afterCursor, decodeCursor, pageOf } from './cursor.js';

const DAY_MS = 24 * 60 * 60_000;
/** 每类告警最多返回的条数 */
const ALERT_LIMIT = ADMIN_ALERT_LIMIT;

const ALERT_TITLES: Record<AdminAlertKind, string> = {
  RUN_FAILED: '执行失败',
  UNKNOWN_OUTCOME: '结果待核对',
  OUTBOX_FAILED: '队列投递失败',
  CREDENTIAL_REJECTED: '服务拒绝平台凭据',
  AGENT_OFFLINE: '服务离线',
  RECONCILE_DIFF: '对账差异',
};

/**
 * 各类告警的来源查询，统一列：key、last_at、n（次数）、label（标题后缀）、detail。
 * 结果不明的 Run、投递失败的 Outbox、离线服务不限时间窗（处理前一直需要关注）；
 * 凭据鉴权失败按用户确认的口径：服务方对平台请求返回 401/403 的尝试，按服务聚合。
 */
/** 有时间窗类别的终点条件（until 未给时不限） */
const untilSql = (col: Prisma.Sql, until?: Date) =>
  until ? Prisma.sql`AND ${col} <= ${until}` : Prisma.empty;

const ALERT_SOURCES: Record<AdminAlertKind, (since: Date, until?: Date) => Prisma.Sql> = {
  RUN_FAILED: (since, until) => Prisma.sql`
    SELECT COALESCE(error_code, 'UNKNOWN_ERROR') AS key, max(finished_at) AS last_at,
           count(*)::int AS n, COALESCE(error_code, '未记录错误码') AS label,
           jsonb_build_object('errorCode', error_code, 'since', ${since.toISOString()}::text) AS detail
    FROM runs WHERE status = 'FAILED' AND finished_at >= ${since}
      ${untilSql(Prisma.sql`finished_at`, until)}
    GROUP BY error_code`,
  UNKNOWN_OUTCOME: () => Prisma.sql`
    SELECT r.id::text AS key, r.updated_at AS last_at, 1 AS n, j.title AS label,
           jsonb_build_object('runId', r.id, 'jobId', r.job_id, 'errorCode', r.error_code) AS detail
    FROM runs r JOIN jobs j ON j.id = r.job_id
    WHERE r.status = 'UNKNOWN_OUTCOME'`,
  OUTBOX_FAILED: () => Prisma.sql`
    SELECT id::text AS key, next_attempt_at AS last_at, attempts AS n, topic AS label,
           jsonb_build_object('topic', topic, 'attempts', attempts, 'lastError', last_error) AS detail
    FROM outbox_events WHERE status = 'FAILED'`,
  CREDENTIAL_REJECTED: (since, until) => Prisma.sql`
    SELECT i.agent_id::text AS key, max(t.started_at) AS last_at, count(*)::int AS n,
           a.name AS label,
           jsonb_build_object('agentId', i.agent_id, 'statusCodes', array_agg(DISTINCT t.status_code),
                              'since', ${since.toISOString()}::text) AS detail
    FROM invocation_attempts t
      JOIN agent_invocations i ON i.id = t.invocation_id
      JOIN agents a ON a.id = i.agent_id
    WHERE t.status_code IN (401, 403) AND t.started_at >= ${since}
      ${untilSql(Prisma.sql`t.started_at`, until)}
    GROUP BY i.agent_id, a.name`,
  AGENT_OFFLINE: () => Prisma.sql`
    SELECT h.agent_id::text AS key, h.changed_at AS last_at, 1 AS n, a.name AS label,
           jsonb_build_object('agentId', h.agent_id, 'reason', h.reason) AS detail
    FROM agent_health_states h JOIN agents a ON a.id = h.agent_id
    WHERE h.status = 'OFFLINE' AND a.current_version_id IS NOT NULL`,
  RECONCILE_DIFF: (since, until) => Prisma.sql`
    SELECT business_key AS key, created_at AS last_at, 1 AS n, kind AS label, detail
    FROM reconcile_alerts WHERE created_at >= ${since} ${untilSql(Prisma.sql`created_at`, until)}`,
};
const REPORT_LIMIT = 100;

/** 18 DES-004：积分冲正与对账、人工处理、评价举报、告警、审计查询。 */
@Injectable()
export class AdminOpsService implements OnModuleDestroy {
  private readonly logger = new Logger(AdminOpsService.name);
  private ratingQueue: Queue | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly acceptanceService: AcceptanceService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.ratingQueue?.close();
  }

  // ───────────── 积分 ─────────────

  /** 冲正（03 仓储：只能冲正注册赠送与管理员调整，同一流水只冲正一次）；审计与冲正同一事务 */
  async reverse(user: AuthUser, ledgerId: string, reason: string) {
    return this.prisma.client.$transaction(async (tx) => {
      const { ledger, created } = await credits.reverse(tx, { ledgerId, actorId: user.id, reason });
      if (created)
        await this.audit.record(
          {
            actorId: user.id,
            action: 'credits.reverse',
            resourceType: 'credit_account',
            resourceId: ledger.userId,
            metadata: { ledgerId, reversalId: ledger.id, delta: ledger.deltaAvailable, reason },
          },
          tx,
        );
      return {
        id: ledger.id,
        userId: ledger.userId,
        deltaAvailable: ledger.deltaAvailable,
        reversalOf: ledger.reversalOf,
        replayed: !created,
      };
    });
  }

  /** 对账：03 账户与流水、11 奖励账户与流水、16 结算与奖励发放 */
  async reconcile(): Promise<AdminReconcileDiff[]> {
    const db = this.prisma.client;
    const [account, reward, settlement] = await Promise.all([
      credits.reconcile(db),
      rewards.reconcileRewards(db),
      acceptance.reconcileSettlements(db),
    ]);
    return [
      ...account.map((d) => ({
        source: 'credits' as const,
        kind: 'ACCOUNT_MISMATCH',
        subjectId: d.userId,
        detail: { ...d },
      })),
      ...reward.map((d) => ({
        source: 'rewards' as const,
        kind: 'REWARD_BALANCE_MISMATCH',
        subjectId: d.developerId,
        detail: { ...d },
      })),
      ...settlement.map((d) => ({
        source: 'settlement' as const,
        kind: d.kind,
        subjectId: d.holdId ?? d.quoteItemId ?? d.jobId ?? '',
        detail: { jobId: d.jobId, holdId: d.holdId, quoteItemId: d.quoteItemId, ...d.detail },
      })),
    ];
  }

  // ───────────── 人工处理 ─────────────

  async manualQueue(): Promise<AdminManualQueue> {
    const db = this.prisma.client;
    const [cases, runs] = await Promise.all([
      this.acceptanceService.manualQueue(),
      db.run.findMany({
        where: {
          status: 'UNKNOWN_OUTCOME',
          assignments: { some: { agentVersion: { agent: { status: 'DISABLED' } } } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 100,
        include: {
          job: { select: { title: true, ownerId: true, owner: { select: { email: true } } } },
          hold: { select: { amount: true } },
          assignments: {
            orderBy: { createdAt: 'asc' },
            select: { agentVersion: { select: { agent: { select: { name: true } } } } },
          },
        },
      }),
    ]);
    return {
      cases: cases.map((c): AdminCaseView => ({
        id: c.id,
        jobId: c.jobId,
        jobTitle: c.job.title,
        ownerId: c.job.ownerId,
        runId: c.runId,
        kind: c.kind,
        status: c.status,
        overLimit: c.overLimit,
        escalatedAt: c.escalatedAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
      })),
      disabledRuns: runs.map((r) => ({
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
      })),
    };
  }

  /** 人工处理（16 handleCase，审计与通知在 16 服务内）：理由作为处理说明 */
  async handleCase(
    user: AuthUser,
    caseId: string,
    action: ManualReviewAction,
    reason: string,
  ): Promise<{ caseId: string; status: string; runId: string | null; replayed: boolean }> {
    const r = await this.acceptanceService.handle(caseId, action, user, reason);
    return { caseId: r.caseId, status: r.status, runId: r.runId, replayed: r.replayed };
  }

  // ───────────── 评价举报 ─────────────

  async reports(): Promise<AdminReportGroup[]> {
    const db = this.prisma.client;
    const groups = await db.reviewReport.groupBy({
      by: ['reviewId'],
      _count: { _all: true },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: 'desc' } },
      take: REPORT_LIMIT,
    });
    if (groups.length === 0) return [];
    const ids = groups.map((g) => g.reviewId);
    const [reviews, recent] = await Promise.all([
      db.agentReview.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          agentId: true,
          rating: true,
          comment: true,
          status: true,
          agent: { select: { name: true } },
        },
      }),
      db.reviewReport.findMany({
        where: { reviewId: { in: ids } },
        orderBy: { createdAt: 'desc' },
        select: { reviewId: true, reason: true },
      }),
    ]);
    const byId = new Map(reviews.map((r) => [r.id, r]));
    const reasons = new Map<string, string[]>();
    for (const r of recent) {
      const list = reasons.get(r.reviewId) ?? [];
      if (list.length < 5) list.push(r.reason);
      reasons.set(r.reviewId, list);
    }
    return groups.flatMap((g) => {
      const r = byId.get(g.reviewId);
      if (!r) return [];
      return [
        {
          reviewId: r.id,
          agentId: r.agentId,
          agentName: r.agent.name,
          rating: r.rating,
          comment: r.comment,
          reviewStatus: r.status,
          reports: g._count._all,
          reasons: reasons.get(r.id) ?? [],
          lastReportedAt: g._max.createdAt!.toISOString(),
        },
      ];
    });
  }

  /**
   * 隐藏 / 恢复评价：条件更新（已是目标状态时不重复写审计），审计同一事务；随后立即刷新评分统计
   * （隐藏的评价不计入评分；刷新失败时由每 10 分钟的定时刷新兜底）。
   */
  async setReviewStatus(
    user: AuthUser,
    reviewId: string,
    to: 'HIDDEN' | 'VISIBLE',
    reason: string,
  ): Promise<{ reviewId: string; status: string; changed: boolean }> {
    const changed = await this.prisma.client.$transaction(async (tx) => {
      const review = await tx.agentReview.findUnique({
        where: { id: reviewId },
        select: { agentId: true },
      });
      if (!review) throw new AppException(ErrorCode.NOT_FOUND, '评价不存在');
      const { count } = await tx.agentReview.updateMany({
        where: { id: reviewId, status: to === 'HIDDEN' ? 'VISIBLE' : 'HIDDEN' },
        data: { status: to },
      });
      if (count === 0) return false;
      await this.audit.record(
        {
          actorId: user.id,
          action: to === 'HIDDEN' ? 'review.hide' : 'review.restore',
          resourceType: 'review',
          resourceId: reviewId,
          metadata: { agentId: review.agentId, reason },
        },
        tx,
      );
      return true;
    });
    if (changed) await this.refreshRatings();
    return { reviewId, status: to, changed };
  }

  private async refreshRatings(): Promise<void> {
    try {
      this.ratingQueue ??= new Queue(QueueName.RATING_ROLLUP, {
        connection: this.redis.queueConnection,
      });
      await this.ratingQueue.add('rollup', {}, { removeOnComplete: 100, removeOnFail: 100 });
    } catch (e) {
      this.logger.warn({ err: e }, '评分统计刷新投递失败，等待定时刷新');
    }
  }

  // ───────────── 告警 ─────────────

  /**
   * 告警列表。每类告警在数据库里先排除已确认（确认之后没有新发生）的条目再取前 ALERT_LIMIT 条，
   * 积压的已确认告警不会挤掉未处理的（CR I-06）。有时间窗的类别按 [since（默认近 7 天）, until]。
   */
  async alerts(q: {
    kind?: AdminAlertKind;
    includeAcked: boolean;
    since?: string;
    until?: string;
  }): Promise<AdminAlert[]> {
    const since = q.since ? new Date(q.since) : new Date(Date.now() - ADMIN_ALERT_DAYS * DAY_MS);
    const until = q.until ? new Date(q.until) : undefined;
    const kinds = q.kind ? [q.kind] : ADMIN_ALERT_KINDS;
    const lists = await Promise.all(
      kinds.map((kind) =>
        this.alertSource(kind, ALERT_SOURCES[kind](since, until), q.includeAcked),
      ),
    );
    return lists.flat().sort((x, y) => Date.parse(y.lastAt) - Date.parse(x.lastAt));
  }

  private async alertSource(
    kind: AdminAlertKind,
    inner: Prisma.Sql,
    includeAcked: boolean,
  ): Promise<AdminAlert[]> {
    const rows = await this.prisma.client.$queryRaw<
      {
        key: string;
        last_at: Date;
        n: number;
        label: string;
        detail: Record<string, unknown> | null;
        ack_by: string | null;
        acked_at: Date | null;
        ack_reason: string | null;
      }[]
    >`
      SELECT s.key, s.last_at, s.n, s.label, s.detail,
             k.actor_id::text AS ack_by, k.acked_at, k.reason AS ack_reason
      FROM (${inner}) s
        LEFT JOIN alert_acks k ON k.kind = ${kind} AND k.key = s.key
      -- 确认之后又有新的发生：重新显示为未确认
      WHERE ${includeAcked} OR k.acked_at IS NULL OR k.acked_at < s.last_at
      ORDER BY s.last_at DESC, s.key
      LIMIT ${ALERT_LIMIT}`;
    return rows.map((r) => ({
      kind,
      key: r.key,
      title: `${ALERT_TITLES[kind]}：${r.label}`,
      count: r.n,
      lastAt: r.last_at.toISOString(),
      detail: r.detail ?? {},
      acked:
        r.acked_at && r.acked_at.getTime() >= r.last_at.getTime()
          ? { by: r.ack_by!, at: r.acked_at.toISOString(), reason: r.ack_reason! }
          : null,
    }));
  }

  async ackAlert(user: AuthUser, kind: AdminAlertKind, key: string, reason: string) {
    const ack = await this.prisma.client.$transaction(async (tx) => {
      const row = await tx.alertAck.upsert({
        where: { kind_key: { kind, key } },
        create: { kind, key, reason, actorId: user.id },
        update: { reason, actorId: user.id, ackedAt: new Date() },
      });
      await this.audit.record(
        {
          actorId: user.id,
          action: 'alert.ack',
          resourceType: 'alert',
          resourceId: `${kind}:${key}`,
          metadata: { kind, key, reason },
        },
        tx,
      );
      return row;
    });
    return { kind, key, ackedAt: ack.ackedAt.toISOString() };
  }

  // ───────────── 审计 ─────────────

  async auditLogs(q: {
    actorId?: string;
    action?: string;
    resourceType?: string;
    resourceId?: string;
    from?: string;
    to?: string;
    cursor?: string;
    limit: number;
  }): Promise<CursorPage<AdminAuditEntry>> {
    const cursor = decodeCursor(q.cursor);
    const and: Prisma.AuditLogWhereInput[] = [];
    if (q.actorId) and.push({ actorId: q.actorId });
    // 动作按前缀筛选（如 admin. 或 credits.）
    if (q.action) and.push({ action: { startsWith: q.action } });
    if (q.resourceType) and.push({ resourceType: q.resourceType });
    if (q.resourceId) and.push({ resourceId: q.resourceId });
    if (q.from || q.to)
      and.push({
        createdAt: {
          ...(q.from ? { gte: new Date(q.from) } : {}),
          ...(q.to ? { lte: new Date(q.to) } : {}),
        },
      });
    if (cursor) and.push(afterCursor(cursor));
    const db = this.prisma.client;
    const rows = await db.auditLog.findMany({
      where: { AND: and },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
    });
    const actorIds = [...new Set(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])))];
    const actors = actorIds.length
      ? await db.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, email: true },
        })
      : [];
    const email = new Map(actors.map((a) => [a.id, a.email]));
    return pageOf(rows, q.limit, (r) => ({
      id: r.id,
      actorId: r.actorId,
      actorEmail: r.actorId ? (email.get(r.actorId) ?? null) : null,
      action: r.action,
      resourceType: r.resourceType,
      resourceId: r.resourceId,
      requestId: r.requestId,
      metadata: r.metadata as Record<string, unknown>,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
