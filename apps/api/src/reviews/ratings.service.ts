import { Injectable } from '@nestjs/common';
import {
  type AgentReviewsView,
  ErrorCode,
  type JobRatingView,
  maskName,
  RATING_LIMITS,
  type RatingSummary,
} from '@agent-studio/contracts';
import { AcceptanceError, type AgentRatingStat } from '@agent-studio/database';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app-exception.js';
import { isServerTime, UUID_RE } from '../common/cursor-keys.js';
import { PrismaService } from '../infra/prisma.service.js';

const DAY_MS = 24 * 60 * 60_000;

/** 评分摘要：样本 < 3 不展示数值（REQ-006“暂无可信评分”），保留样本数与统计窗口。 */
export function ratingSummary(stat: AgentRatingStat | null | undefined): RatingSummary {
  const count = stat?.sampleCount ?? 0;
  const trusted = count >= RATING_LIMITS.minSamples && stat?.avgRating != null;
  return {
    value: trusted ? Math.round(stat!.avgRating! * 100) / 100 : null,
    sampleCount: count,
    trusted,
    windowDays: stat?.windowDays ?? RATING_LIMITS.windowDays,
  };
}

interface Cursor {
  t: string;
  id: string;
}

/**
 * 评价与评分（16 DES-004）：任务完成后发布者对每个实际交付服务的 Agent 评价一条（30 天内可改）；
 * 同一用户对同一 Agent 24 小时内的多条评价只有第一条计入评分（防刷）。评分统计由 Worker 每 10 分钟刷新。
 */
@Injectable()
export class RatingsService {
  constructor(private readonly prisma: PrismaService) {}

  private get db() {
    return this.prisma.client;
  }

  /** 实际交付过该任务的服务（任一 Run 中节点成功） */
  /** 实际交付的服务：被验收的 Run（任务当前 Run）中成功的节点；被拒绝重做的旧 Run 不算 */
  private async servedAgents(runId: string | null) {
    if (!runId) return new Map<string, string>();
    const rows = await this.db.nodeRun.findMany({
      where: { runId, status: 'SUCCEEDED' },
      select: {
        assignment: {
          select: {
            agentId: true,
            agentVersion: { select: { snapshot: true, agent: { select: { name: true } } } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    const out = new Map<string, string>();
    for (const r of rows) {
      const a = r.assignment;
      const n = (a.agentVersion.snapshot as { name?: unknown } | null)?.name;
      if (!out.has(a.agentId))
        out.set(a.agentId, typeof n === 'string' && n ? n : a.agentVersion.agent.name);
    }
    return out;
  }

  private async ownJob(userId: string, jobId: string) {
    const job = await this.db.job.findUnique({ where: { id: jobId } });
    if (!job || job.ownerId !== userId) throw new AppException(ErrorCode.NOT_FOUND, '资源不存在');
    return job;
  }

  /** 任务发布者本任务的评价（每个实际交付的服务一项） */
  async jobRatings(userId: string, jobId: string): Promise<JobRatingView[]> {
    const job = await this.ownJob(userId, jobId);
    const served = await this.servedAgents(job.currentRunId);
    const mine = await this.db.agentReview.findMany({ where: { jobId, reviewerId: userId } });
    const completed = job.status === 'COMPLETED';
    return [...served].map(([agentId, agentName]) => {
      const r = mine.find((m) => m.agentId === agentId);
      const until = r ? new Date(r.createdAt.getTime() + RATING_LIMITS.editDays * DAY_MS) : null;
      return {
        agentId,
        agentName,
        reviewId: r?.id ?? null,
        rating: r?.rating ?? null,
        comment: r?.comment ?? '',
        editableUntil: until?.toISOString() ?? null,
        canEdit: completed && (!until || until.getTime() > Date.now()),
      };
    });
  }

  /** `POST /jobs/:id/ratings`：提交或修改评价（重复提交为更新） */
  async rate(
    user: AuthUser,
    jobId: string,
    body: { agentId: string; rating: number; comment: string },
  ): Promise<JobRatingView> {
    await this.db.$transaction(async (tx) => {
      const job = await tx.job.findUnique({ where: { id: jobId } });
      if (!job || job.ownerId !== user.id) throw new AcceptanceError('NOT_FOUND', '资源不存在');
      if (job.status !== 'COMPLETED')
        throw new AcceptanceError('INVALID_STATE', '任务验收完成后才能评价');
      const served = job.currentRunId
        ? await tx.nodeRun.count({
            where: {
              runId: job.currentRunId,
              status: 'SUCCEEDED',
              assignment: { agentId: body.agentId },
            },
          })
        : 0;
      if (served === 0) throw new AcceptanceError('FORBIDDEN', '只能评价实际为该任务交付的服务');
      // 同一评价人对同一服务的评价串行化：防刷判定与唯一约束不受并发影响
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`review:${user.id}:${body.agentId.toLowerCase()}`}, 0))`;
      const existing = await tx.agentReview.findUnique({
        where: {
          jobId_agentId_reviewerId: { jobId, agentId: body.agentId, reviewerId: user.id },
        },
      });
      if (existing) {
        if (existing.createdAt.getTime() + RATING_LIMITS.editDays * DAY_MS <= Date.now())
          throw new AcceptanceError(
            'INVALID_STATE',
            `评价提交 ${RATING_LIMITS.editDays} 天后不能修改`,
          );
        await tx.agentReview.update({
          where: { id: existing.id },
          data: { rating: body.rating, comment: body.comment },
        });
        return;
      }
      const recent = await tx.agentReview.count({
        where: {
          reviewerId: user.id,
          agentId: body.agentId,
          counted: true,
          createdAt: { gt: new Date(Date.now() - RATING_LIMITS.dedupHours * 60 * 60_000) },
        },
      });
      await tx.agentReview.create({
        data: {
          jobId,
          agentId: body.agentId,
          reviewerId: user.id,
          rating: body.rating,
          comment: body.comment,
          counted: recent === 0,
        },
      });
    });
    const views = await this.jobRatings(user.id, jobId);
    return views.find((v) => v.agentId.toLowerCase() === body.agentId.toLowerCase())!;
  }

  /** 举报评价（P0 只记录，处理见 18）；同一用户对同一评价只记一次 */
  async report(user: AuthUser, reviewId: string, reason: string): Promise<void> {
    const review = await this.db.agentReview.findUnique({ where: { id: reviewId } });
    if (!review || review.status !== 'VISIBLE')
      throw new AppException(ErrorCode.NOT_FOUND, '评价不存在');
    await this.db.reviewReport.createMany({
      data: [{ reviewId, reporterId: user.id, reason }],
      skipDuplicates: true,
    });
  }

  /** 公开评价分页（不含任务内容，评价人昵称脱敏）。可发现性由调用方（市场）判定。 */
  async agentReviews(
    agentId: string,
    q: { cursor?: string; limit: number },
  ): Promise<AgentReviewsView> {
    const c = decodeCursor(q.cursor);
    const rows = await this.db.agentReview.findMany({
      where: {
        agentId,
        status: 'VISIBLE',
        ...(c
          ? {
              OR: [
                { createdAt: { lt: new Date(c.t) } },
                { createdAt: new Date(c.t), id: { lt: c.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      include: { reviewer: { select: { nickname: true } } },
    });
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const stat = await this.db.agentRatingStat.findUnique({ where: { agentId } });
    return {
      stats: { ...ratingSummary(stat), refreshedAt: stat?.refreshedAt.toISOString() ?? null },
      items: page.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        reviewerName: maskName(r.reviewer.nickname),
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
      nextCursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify({ t: last.createdAt.toISOString(), id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  }

  /** 批量评分摘要（市场卡片、匹配质量分） */
  async summaries(agentIds: string[]): Promise<Map<string, RatingSummary>> {
    if (agentIds.length === 0) return new Map();
    const stats = await this.db.agentRatingStat.findMany({
      where: { agentId: { in: agentIds } },
    });
    const byId = new Map(stats.map((s) => [s.agentId, s]));
    return new Map(agentIds.map((id) => [id, ratingSummary(byId.get(id.toLowerCase()))]));
  }
}

function decodeCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>;
    // 时间键与 ID 按市场游标同一规则校验（CR S-01）
    if (isServerTime(v.t) && typeof v.id === 'string' && UUID_RE.test(v.id))
      return { t: v.t, id: v.id };
  } catch {
    // 走下面的错误
  }
  throw new AppException(ErrorCode.VALIDATION_FAILED, '分页游标无效', [
    { path: 'cursor', message: '分页游标无效' },
  ]);
}
