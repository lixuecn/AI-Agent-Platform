import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type AcceptanceView,
  type AcceptResultView,
  ErrorCode,
  type ManualReviewAction,
  type RedoRequest,
  type RedoResultView,
  type RejectResultView,
  type ReviewCaseKind,
  type ReviewCaseStatus,
  type ReviewCaseView,
  type ReviewDecisionRequest,
  runChannel,
} from '@agent-studio/contracts';
import {
  acceptance,
  type Prisma,
  type ReviewCase,
  type TransactionClient,
} from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app-exception.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RedisService } from '../infra/redis.service.js';
import { sha256, stableStringify } from '../jobs/digest.js';
import { claimIdempotency } from '../jobs/idempotency.js';
import { assertJobQuota } from '../jobs/quota.js';

const REVIEW_SCOPE = 'jobs.review';
const REDO_SCOPE = 'jobs.redo';

const notFound = () => new AppException(ErrorCode.NOT_FOUND, '资源不存在');

/** 重做因原服务不可执行而转人工：作为幂等响应记录，重放时同样返回 409 */
interface RedoEscalated {
  escalated: true;
  message: string;
  runId: string;
}

/** 请求绑定的执行必须仍是任务当前待验收的那次（CR B-03） */
function assertSameRun(job: acceptance.LockedJob, runId: string) {
  if (job.status !== 'REVIEWING' || !job.currentRunId)
    throw new AppException(ErrorCode.INVALID_STATE, '任务不在待验收状态');
  if (job.currentRunId.toLowerCase() !== runId.toLowerCase())
    throw new AppException(ErrorCode.INVALID_STATE, '本次交付已变化，请刷新后重新确认');
}

export function caseView(c: ReviewCase): ReviewCaseView {
  return {
    id: c.id,
    runId: c.runId,
    kind: c.kind as ReviewCaseKind,
    status: c.status as ReviewCaseStatus,
    reason: c.reason,
    expectation: c.expectation,
    overLimit: c.overLimit,
    newRunId: c.newRunId,
    createdAt: c.createdAt.toISOString(),
    handledAt: c.handledAt?.toISOString() ?? null,
    // 人工处理（MANUAL → 结算/退还/重做）时平台写入的处理意见；用户验收与拒绝不写 note
    handlerNote: c.handledBy ? c.note : null,
  };
}

const nameOf = (snapshot: unknown, fallback: string) => {
  const n = (snapshot as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n ? n : fallback;
};

/**
 * 成果验收、拒绝、重做与人工处理（16 DES-001 / DES-002）。
 * 核心规则在 database `acceptance` 仓储（API 与 18 共用）；这里负责鉴权、幂等键与事件通知。
 */
@Injectable()
export class AcceptanceService {
  private readonly logger = new Logger(AcceptanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  // ───────────── 验收面板 ─────────────

  async view(userId: string, jobId: string): Promise<AcceptanceView> {
    const job = await this.db.job.findUnique({ where: { id: jobId } });
    if (!job || job.ownerId !== userId) throw notFound();
    const run = job.currentRunId
      ? await this.db.run.findUnique({
          where: { id: job.currentRunId },
          include: { hold: true, quote: { select: { total: true } } },
        })
      : null;
    const history = await this.db.reviewCase.findMany({
      where: { jobId },
      orderBy: { createdAt: 'asc' },
    });
    const redoUsed = history.filter((c) => c.newRunId !== null).length;
    const current = run ? (history.find((c) => c.runId === run.id) ?? null) : null;
    const empty: AcceptanceView = {
      jobId,
      runId: run?.id ?? null,
      canAccept: false,
      canReject: false,
      canRedo: false,
      partial: job.partialDelivery,
      items: [],
      settleCredits: 0,
      serviceCredits: 0,
      platformFee: 0,
      releaseCredits: 0,
      heldCredits: 0,
      redoCredits: 0,
      redoUsed,
      redoLimit: this.env.JOB_MAX_REDO,
      case: current ? caseView(current) : null,
      history: history.map(caseView),
    };
    if (!run) return empty;
    const s = await acceptance.settlementOf(this.db, run);
    const versions = await this.db.agentVersion.findMany({
      where: { id: { in: s.items.map((i) => i.agentVersionId) } },
      select: { id: true, snapshot: true, agent: { select: { name: true } } },
    });
    const names = new Map(versions.map((v) => [v.id, nameOf(v.snapshot, v.agent.name)]));
    const reviewing =
      job.status === 'REVIEWING' && ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status);
    const held = run.hold.status === 'HELD' ? run.hold.amount : 0;
    return {
      ...empty,
      canAccept: reviewing,
      canReject: reviewing && (!current || current.kind === 'OVERDUE'),
      canRedo: reviewing && current?.status === 'OPEN',
      items: s.items.map((i) => ({
        nodeId: i.nodeKey,
        label: i.label,
        agentId: i.agentId,
        agentName: names.get(i.agentVersionId) ?? '',
        serviceCredits: i.serviceCredits,
        delivered: i.delivered,
      })),
      settleCredits: run.hold.status === 'HELD' ? s.total : (run.hold.consumed ?? 0),
      serviceCredits: s.serviceCredits,
      platformFee: s.platformFee,
      releaseCredits:
        run.hold.status === 'HELD' ? held - s.total : run.hold.amount - (run.hold.consumed ?? 0),
      heldCredits: held,
      redoCredits: acceptance.redoCreditsOf(await acceptance.redoQuoteTotal(this.db, run)),
    };
  }

  // ───────────── 验收 / 拒绝 ─────────────

  /**
   * `POST /jobs/:id/review`（幂等键）：通过 → 结算完成；拒绝 → 记录原因，任务保持待验收。
   * 请求绑定用户确认的那次执行（runId），通过时还要确认结算金额：任务已进入另一次待验收、
   * 或金额与用户看到的不一致时返回 409，要求刷新后重新确认（CR B-03）。
   */
  async decide(
    user: AuthUser,
    jobId: string,
    body: ReviewDecisionRequest,
    key: string,
  ): Promise<AcceptResultView | RejectResultView> {
    const hash = sha256(stableStringify({ jobId: jobId.toLowerCase(), body }));
    const result = await this.idempotent<AcceptResultView | RejectResultView>(
      user.id,
      REVIEW_SCOPE,
      key,
      hash,
      async (tx) => {
        const job = await this.ownJob(tx, user.id, jobId);
        assertSameRun(job, body.runId);
        if (body.decision === 'accept') {
          const run = await tx.run.findUniqueOrThrow({ where: { id: job.currentRunId! } });
          const s = await acceptance.settlementOf(tx, run);
          if (s.total !== body.settleCredits)
            throw new AppException(
              ErrorCode.INVALID_STATE,
              `结算金额已变化（应结算 ${s.total} 积分），请刷新后重新确认`,
            );
          const r = await acceptance.settleReview(tx, job, { caseStatus: 'ACCEPTED' });
          return {
            jobId,
            runId: r.runId,
            status: 'COMPLETED',
            settledCredits: r.settledCredits,
            releasedCredits: r.releasedCredits,
          } satisfies AcceptResultView;
        }
        const c = await acceptance.rejectReview(tx, job, {
          reason: body.reason,
          expectation: body.expectation ?? null,
          maxRedo: this.env.JOB_MAX_REDO,
        });
        return { jobId, case: caseView(c) } satisfies RejectResultView;
      },
      () => 200,
    );
    await this.notify('runId' in result ? result.runId : result.case.runId);
    return result;
  }

  // ───────────── 重做 ─────────────

  /**
   * `POST /jobs/:id/redo`（幂等键）：已拒绝且未超限时，沿用原执行定义创建新 Run 与新冻结。
   * 全部检查都在幂等认领与任务行锁之后（CR I-02）：执行绑定、处理单状态、冻结金额、受理配额（CR I-01）、
   * 原服务版本可执行性。原服务不可执行时处理单转人工并提交，响应记为“已转人工”，同键重放返回同样的 409。
   */
  async redo(
    user: AuthUser,
    jobId: string,
    body: RedoRequest,
    key: string,
  ): Promise<RedoResultView> {
    const hash = sha256(stableStringify({ jobId: jobId.toLowerCase(), body }));
    const result = await this.idempotent<RedoResultView | RedoEscalated>(
      user.id,
      REDO_SCOPE,
      key,
      hash,
      async (tx) => {
        const job = await this.ownJob(tx, user.id, jobId);
        assertSameRun(job, body.runId);
        const c = await acceptance.caseOfRun(tx, job.currentRunId!);
        if (!c || c.kind !== 'REJECTED')
          throw new AppException(ErrorCode.INVALID_STATE, '请先拒绝本次交付并填写原因');
        if (c.status === 'MANUAL')
          throw new AppException(
            ErrorCode.INVALID_STATE,
            c.overLimit ? '重做次数已用完，已转人工处理' : '已转人工处理，请等待处理结果',
          );
        if (c.status !== 'OPEN') throw new AppException(ErrorCode.INVALID_STATE, '本次交付已处理');
        const run = await tx.run.findUniqueOrThrow({
          where: { id: job.currentRunId! },
          select: { id: true, quoteId: true },
        });
        const expected = acceptance.redoCreditsOf(await acceptance.redoQuoteTotal(tx, run));
        if (body.heldCredits !== expected)
          throw new AppException(ErrorCode.QUOTE_STALE, `重做需冻结 ${expected} 积分，请重新确认`);
        // 原服务版本已不可执行（暂停、下线、禁用）：不发起注定失败的重做，转人工处理
        const blocked = await acceptance.redoBlockedReason(tx, job.currentRunId!, user.id);
        if (blocked) {
          await acceptance.escalateOverdue(tx, job);
          return {
            escalated: true,
            message: `原服务当前不可执行（${blocked}），无法按原定义重做，已转人工处理`,
            runId: job.currentRunId!,
          } satisfies RedoEscalated;
        }
        await assertJobQuota(tx, user.id);
        const r = await acceptance.createRedoRun(tx, job, { caseId: c.id });
        return {
          jobId,
          runId: r.runId,
          status: 'QUEUED',
          heldCredits: r.heldCredits,
          eventsUrl: `/api/v1/runs/${r.runId}/events`,
        } satisfies RedoResultView;
      },
      // 记录实际响应状态（CR R2-S01）：受理 202，转人工 409
      (r) => ('escalated' in r ? 409 : 202),
    );
    await this.notify(result.runId);
    if ('escalated' in result) throw new AppException(ErrorCode.INVALID_STATE, result.message);
    return result;
  }

  // ───────────── 人工处理（REQ-003.03，供 18 调用） ─────────────

  /** 批准重做 / 按交付结算 / 全额退还；写审计（同事务）；同一处理单重复处理只生效一次。 */
  async handle(
    caseId: string,
    action: ManualReviewAction,
    handler: { id: string },
    note?: string | null,
  ): Promise<acceptance.ManualResult> {
    const result = await this.db.$transaction(
      async (tx) => {
        const r = await acceptance.handleCase(tx, caseId, action, { handledBy: handler.id, note });
        if (!r.replayed)
          await this.audit.record(
            {
              actorId: handler.id,
              action: `review_case.${action}`,
              resourceType: 'review_case',
              resourceId: caseId,
              metadata: { status: r.status, runId: r.runId, note: note ?? null },
            },
            tx,
          );
        return r;
      },
      { maxWait: 5_000, timeout: 20_000 },
    );
    const c = await this.db.reviewCase.findUnique({ where: { id: caseId } });
    if (c) await this.notify(result.runId ?? c.runId);
    return result;
  }

  /** 人工处理队列（18 展示） */
  manualQueue() {
    return acceptance.manualQueue(this.db);
  }

  // ───────────── 工具 ─────────────

  private async ownJob(tx: TransactionClient, userId: string, jobId: string) {
    const job = await acceptance.lockJob(tx, jobId);
    if (!job || job.ownerId !== userId) throw notFound();
    return job;
  }

  /** 幂等：认领、业务写入与响应（含实际 HTTP 状态）在同一事务提交；同键重复请求返回首次结果。 */
  private async idempotent<T>(
    userId: string,
    scope: string,
    key: string,
    hash: string,
    fn: (tx: TransactionClient) => Promise<T>,
    statusOf: (body: T) => number,
  ): Promise<T> {
    return this.db.$transaction(
      async (tx) => {
        const claim = await claimIdempotency<T>(tx, userId, key, hash, scope);
        if (claim.replayed) return claim.body;
        const body = await fn(tx);
        await tx.idempotencyRecord.update({
          where: { id: claim.recordId },
          data: {
            responseStatus: statusOf(body),
            responseBody: body as unknown as Prisma.InputJsonValue,
          },
        });
        return body;
      },
      { maxWait: 5_000, timeout: 20_000 },
    );
  }

  /** 事件提交后发布通知（14 SSE）；失败不影响业务。 */
  private async notify(runId: string): Promise<void> {
    try {
      const run = await this.db.run.findUnique({
        where: { id: runId },
        select: { lastEventSeq: true },
      });
      if (run) await this.redis.client.publish(runChannel(runId), String(run.lastEventSeq));
    } catch (e) {
      this.logger.warn({ err: e, runId }, 'run 事件通知发布失败');
    }
  }
}
