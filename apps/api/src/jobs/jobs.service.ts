import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { schemaIssues } from '@agent-studio/agent-gateway';
import {
  ACTIVE_JOB_STATUSES,
  type CreateJobRequest,
  type CreateJobResponse,
  type DataRecipient,
  DATA_POLICIES,
  ErrorCode,
  type ErrorDetail,
  type ExecutableReason,
  EXECUTION_MODES,
  JOB_LIMITS,
  MATCH_FILTER_REASON_LABELS,
  type MatchFilterReason,
  type QuoteCandidateView,
  type QuoteRequestParsed,
  type QuoteView,
  agentTimeoutSeconds,
  runChannel,
  type WorkflowDefinition,
} from '@agent-studio/contracts';
import {
  credits,
  type Prisma,
  pricing,
  registry,
  runs,
  type TransactionClient,
  workflows,
} from '@agent-studio/database';
import { compileWorkflow, workflowDeadlineMs } from '@agent-studio/workflow-engine';
import type { AuthUser } from '../auth/auth.types.js';
import { ENV, type Env } from '../config/env.js';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RedisService } from '../infra/redis.service.js';
import { MatchingService } from '../scheduler/matching/matching.service.js';
import { inputDigestOf, sha256, stableStringify } from './digest.js';
import { planTemplate, templateRecipients } from './template-quote.js';

const EXECUTABLE_REASON_LABELS: Record<ExecutableReason, string> = {
  NOT_FOUND: '服务不存在',
  NOT_PUBLISHED: '服务未发布',
  PAUSED: '服务已暂停',
  DISABLED: '服务已被禁用',
  PRIVATE: '服务未公开',
  OFFLINE: '服务当前离线',
  DEVELOPER_INACTIVE: '服务方身份已失效',
  CREDENTIAL_REVOKED: '服务凭据不可用',
};

const IDEMPOTENCY_SCOPE = 'jobs.create';
const RETRY_IDEMPOTENCY_SCOPE = 'jobs.retry';
/** P0 单节点任务的子任务键 */
const MAIN_KEY = 'main';

type DataPolicy = (typeof DATA_POLICIES)[number];
type ExecutionMode = (typeof EXECUTION_MODES)[number];

interface Chosen {
  agentId: string;
  agentVersionId: string;
  capabilityId: string;
  score: number | null;
  reasons: string[];
}

const notFound = () => new AppException(ErrorCode.NOT_FOUND, '资源不存在');
const stale = (message = '报价后服务版本、价格或平台费规则已变化，请重新报价') =>
  new AppException(ErrorCode.QUOTE_STALE, message);

/**
 * 报价与受理（13 DES-003）。
 * 报价只生成快照，不冻结积分、不创建任务；受理在一个事务内创建任务、Run、冻结、节点与 Outbox，
 * 幂等记录与业务写入同事务（并发同键在唯一索引上等待，只有一份生效）。
 */
@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly matching: MatchingService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  // ───────────── 报价（REQ-001） ─────────────

  /**
   * `retryOfJobId` 只由服务端的重新执行入口传入（CR：公开报价接口不接受它，
   * 否则可借原任务的名义提交不同输入，而 Worker 发送的是原任务输入）。
   */
  async quote(
    user: AuthUser,
    req: QuoteRequestParsed,
    retryOfJobId?: string,
    persist?: (save: (tx: TransactionClient) => Promise<QuoteView>) => Promise<QuoteView>,
  ): Promise<QuoteView> {
    const db = this.db;
    const deadline = req.deadline ? new Date(req.deadline) : null;
    if (deadline && deadline.getTime() <= Date.now())
      throw invalid('deadline', '期限必须晚于当前时间');
    if (retryOfJobId) await this.assertRetryable(db, user.id, retryOfJobId);
    const attachments = await this.ownAttachments(user.id, req.attachmentIds);
    if (req.mode === 'template')
      return this.templateQuote(user, req, attachments, deadline, retryOfJobId, persist);

    // 选定服务
    let chosen: Chosen;
    let alternatives: QuoteCandidateView[] = [];
    if (req.mode === 'agent') {
      const r = await registry.resolveExecutableVersion(db, req.agentId!, {
        version: req.agentVersion,
        viewerId: user.id,
      });
      if (!r.ok)
        throw new AppException(ErrorCode.AGENT_NOT_EXECUTABLE, '所选服务当前不可执行', [
          { path: 'agentId', message: `${r.reason}：${EXECUTABLE_REASON_LABELS[r.reason]}` },
        ]);
      const caps = r.value.version.capabilities;
      const wanted = req.requiredCapabilities?.[0];
      const cap = wanted ? caps.find((c) => c.capabilityId === wanted) : caps[0];
      if (!cap)
        throw new AppException(ErrorCode.AGENT_NOT_EXECUTABLE, '所选服务不提供所需能力', [
          { path: 'requiredCapabilities', message: '能力不匹配' },
        ]);
      const issues = schemaIssues(cap.inputSchema, req.input);
      if (issues.length > 0)
        throw new AppException(
          ErrorCode.INPUT_INVALID,
          '输入不符合服务的输入格式',
          issues.slice(0, 20).map((m) => ({ path: 'input', message: m })),
        );
      chosen = {
        agentId: r.value.agentId,
        agentVersionId: r.value.version.id,
        capabilityId: cap.capabilityId,
        score: null,
        reasons: ['用户指定的服务'],
      };
    } else {
      const m = await this.matching.match({
        requiredCapabilities: req.requiredCapabilities!,
        input: req.input,
        budgetCredits: req.budgetCredits,
        viewerId: user.id,
      });
      const group = m.byCapability[0]!;
      const [first, ...rest] = group.candidates;
      if (!first) throw noMatch(m.filtered, m.complete);
      chosen = {
        agentId: first.agentId,
        agentVersionId: first.agentVersionId,
        capabilityId: group.capabilityId,
        score: first.score.total,
        reasons: first.reasons,
      };
      alternatives = rest.map((c) => ({
        agentId: c.agentId,
        agentName: c.name,
        version: c.version,
        totalCredits: c.price.total,
        score: c.score.total,
        reasons: c.reasons,
        queued: c.queued,
      }));
    }

    // 价格（11 报价计算：价格版本 + 当前平台费规则）
    const q = await pricing.quote(db, [{ agentVersionId: chosen.agentVersionId }]);
    const line = q.lines[0]!;
    if (q.total > req.budgetCredits)
      throw new AppException(ErrorCode.BUDGET_TOO_LOW, '报价超出预算', [
        {
          path: 'budgetCredits',
          message: `报价合计 ${q.total} 积分，超出预算 ${q.total - req.budgetCredits} 积分`,
        },
      ]);
    const account = await db.creditAccount.findUnique({ where: { userId: user.id } });
    const available = account?.available ?? 0;
    if (q.total > available)
      throw new AppException(ErrorCode.BUDGET_TOO_LOW, '可用积分不足以支付报价', [
        { path: 'availableCredits', message: `还差 ${q.total - available} 积分` },
      ]);

    const version = await db.agentVersion.findUniqueOrThrow({
      where: { id: chosen.agentVersionId },
      include: { agent: { include: { developer: { include: { developerProfile: true } } } } },
    });
    const agentName = nameOf(version.snapshot, version.agent.name);
    const recipients: DataRecipient[] = [
      {
        agentId: chosen.agentId,
        agentName,
        developerName: version.agent.developer.developerProfile?.displayName ?? '服务方',
        dataPolicy: version.dataPolicy as DataPolicy,
        fields: Object.keys(req.input).sort(),
        attachments: attachments.map((a) => ({ id: a.id, filename: a.filename })),
      },
    ];
    const attachmentIds = attachments.map((a) => a.id);
    const save = async (tx: TransactionClient): Promise<QuoteView> => {
      const created = await tx.quote.create({
        data: {
          ownerId: user.id,
          jobId: retryOfJobId ?? null,
          title: req.title,
          description: req.description,
          mode: req.mode === 'agent' ? 'AGENT' : 'AUTO',
          input: req.input as Prisma.InputJsonValue,
          attachmentIds,
          inputDigest: inputDigestOf({
            title: req.title,
            description: req.description,
            input: req.input,
            attachmentIds,
            deadline,
          }),
          budgetCredits: req.budgetCredits,
          serviceCredits: q.subtotal,
          platformFee: q.platformFee,
          total: q.total,
          feeRuleVersion: q.feeRuleVersion,
          dataRecipients: recipients as unknown as Prisma.InputJsonValue,
          alternatives: alternatives as unknown as Prisma.InputJsonValue,
          deadline,
          expiresAt: new Date(Date.now() + JOB_LIMITS.quoteTtlMs),
          items: {
            create: {
              subtaskKey: MAIN_KEY,
              capabilityId: chosen.capabilityId,
              agentId: chosen.agentId,
              agentVersionId: chosen.agentVersionId,
              priceVersionId: line.priceVersionId,
              serviceCredits: line.amount,
              score: chosen.score,
              reasons: chosen.reasons,
            },
          },
        },
      });
      return {
        quoteId: created.id,
        expiresAt: created.expiresAt.toISOString(),
        assignments: [
          {
            subtaskKey: MAIN_KEY,
            capabilityId: chosen.capabilityId,
            agentId: chosen.agentId,
            agentName,
            version: version.version,
            executionMode: version.executionMode as ExecutionMode,
            serviceCredits: line.amount,
            reasons: chosen.reasons,
          },
        ],
        alternatives,
        serviceCredits: q.subtotal,
        platformFeeCredits: q.platformFee,
        quotedTotalCredits: q.total,
        feeRuleVersion: q.feeRuleVersion,
        budgetCredits: req.budgetCredits,
        availableCredits: available,
        dataRecipients: recipients,
        requiresConfirmation: true,
      };
    };
    // 报价写入可由调用方放进自己的短事务（重新执行：与幂等记录同事务提交）
    return persist ? persist(save) : save(this.db as unknown as TransactionClient);
  }

  /**
   * 模板任务报价（15 REQ-003）：每个服务节点一个报价项（固定服务直接报价，否则匹配取第一名），
   * 总报价 = 服务费之和 + 按总服务费计算的平台费；数据接收方按节点列出（含各节点会收到的上游输出）。
   */
  private async templateQuote(
    user: AuthUser,
    req: QuoteRequestParsed,
    attachments: { id: string; filename: string }[],
    deadline: Date | null,
    retryOfJobId: string | undefined,
    persist?: (save: (tx: TransactionClient) => Promise<QuoteView>) => Promise<QuoteView>,
  ): Promise<QuoteView> {
    const db = this.db;
    const plan = await planTemplate(db, this.matching, {
      workflowId: req.workflowId!,
      workflowVersion: req.workflowVersion,
      input: req.input,
      budgetCredits: req.budgetCredits,
      viewerId: user.id,
    });
    const q = await pricing.quote(
      db,
      plan.choices.map((c) => ({ agentVersionId: c.agentVersionId })),
    );
    if (q.total > req.budgetCredits)
      throw new AppException(ErrorCode.BUDGET_TOO_LOW, '报价超出预算', [
        {
          path: 'budgetCredits',
          message: `报价合计 ${q.total} 积分，超出预算 ${q.total - req.budgetCredits} 积分`,
        },
      ]);
    const account = await db.creditAccount.findUnique({ where: { userId: user.id } });
    const available = account?.available ?? 0;
    if (q.total > available)
      throw new AppException(ErrorCode.BUDGET_TOO_LOW, '可用积分不足以支付报价', [
        { path: 'availableCredits', message: `还差 ${q.total - available} 积分` },
      ]);
    const { recipients, assignments } = await templateRecipients(db, plan, attachments);
    const attachmentIds = attachments.map((a) => a.id);
    const save = async (tx: TransactionClient): Promise<QuoteView> => {
      const created = await tx.quote.create({
        data: {
          ownerId: user.id,
          jobId: retryOfJobId ?? null,
          title: req.title,
          description: req.description,
          mode: 'TEMPLATE',
          workflowVersionId: plan.version.id,
          input: req.input as Prisma.InputJsonValue,
          attachmentIds,
          inputDigest: inputDigestOf({
            title: req.title,
            description: req.description,
            input: req.input,
            attachmentIds,
            deadline,
          }),
          budgetCredits: req.budgetCredits,
          serviceCredits: q.subtotal,
          platformFee: q.platformFee,
          total: q.total,
          feeRuleVersion: q.feeRuleVersion,
          dataRecipients: recipients as unknown as Prisma.InputJsonValue,
          alternatives: [],
          deadline,
          expiresAt: new Date(Date.now() + JOB_LIMITS.quoteTtlMs),
          items: {
            create: plan.choices.map((c, i) => ({
              subtaskKey: c.node.id,
              capabilityId: c.node.data.capabilityId,
              agentId: c.agentId,
              agentVersionId: c.agentVersionId,
              priceVersionId: q.lines[i]!.priceVersionId,
              serviceCredits: q.lines[i]!.amount,
              score: c.score,
              reasons: c.reasons,
            })),
          },
        },
      });
      return {
        quoteId: created.id,
        expiresAt: created.expiresAt.toISOString(),
        assignments: assignments.map((a, i) => ({ ...a, serviceCredits: q.lines[i]!.amount })),
        alternatives: [],
        serviceCredits: q.subtotal,
        platformFeeCredits: q.platformFee,
        quotedTotalCredits: q.total,
        feeRuleVersion: q.feeRuleVersion,
        budgetCredits: req.budgetCredits,
        availableCredits: available,
        dataRecipients: recipients,
        requiresConfirmation: true,
        workflow: {
          workflowId: plan.version.workflowId,
          versionId: plan.version.id,
          version: plan.version.version,
          name: plan.version.name,
        },
      };
    };
    return persist ? persist(save) : save(this.db as unknown as TransactionClient);
  }

  /**
   * 重新执行（REQ-013，带幂等键）：同键重复请求返回首次的报价，不重复创建。
   * 报价计算（匹配、外部只读查询）在事务外完成；认领幂等键、创建报价、写入响应在同一短事务内提交（CR 第 3 轮 N-04）：
   * 进程在任一步崩溃都整体回滚，不留“处理中”记录卡住同键；并发同键在唯一索引上等待前者提交后返回其报价。
   */
  async retryQuote(
    user: AuthUser,
    jobId: string,
    budget: number | undefined,
    key: string,
  ): Promise<QuoteView> {
    const hash = sha256(stableStringify({ jobId: jobId.toLowerCase(), budget: budget ?? null }));
    // 已完成的同键请求直接重放（即使原任务已重新受理、不再可重新执行）
    const replay = async () => {
      const done = await this.db.idempotencyRecord.findUnique({
        where: { userId_scope_key: { userId: user.id, scope: RETRY_IDEMPOTENCY_SCOPE, key } },
      });
      // 只认已写入响应的记录：旧版本遗留的“处理中”记录（responseStatus = 0）不当作成功（R4-04）
      if (!done || done.responseStatus === 0 || done.expiresAt <= new Date()) return null;
      if (done.requestHash !== hash)
        throw new AppException(ErrorCode.IDEMPOTENCY_CONFLICT, '幂等键已用于不同的请求');
      return done.responseBody as unknown as QuoteView;
    };
    const first = await replay();
    if (first) return first;
    try {
      return await this.buildRetryQuote(user, jobId, budget, (save) =>
        this.db.$transaction(
          async (tx) => {
            const claim = await claimIdempotency<QuoteView>(
              tx,
              user.id,
              key,
              hash,
              RETRY_IDEMPOTENCY_SCOPE,
            );
            if (claim.replayed) return claim.body;
            const view = await save(tx);
            await tx.idempotencyRecord.update({
              where: { id: claim.recordId },
              data: { responseStatus: 200, responseBody: view as unknown as Prisma.InputJsonValue },
            });
            return view;
          },
          { maxWait: 5_000, timeout: 20_000 },
        ),
      );
    } catch (e) {
      // 计算期间同键的另一请求已完成并改变了业务状态（如已重新受理）：返回首次结果而不是业务错误（R4-04）
      if (e instanceof AppException) {
        const later = await replay();
        if (later) return later;
      }
      throw e;
    }
  }

  private async buildRetryQuote(
    user: AuthUser,
    jobId: string,
    budget: number | undefined,
    persist: (save: (tx: TransactionClient) => Promise<QuoteView>) => Promise<QuoteView>,
  ): Promise<QuoteView> {
    const job = await this.assertRetryable(this.db, user.id, jobId);
    if (job.mode === 'TEMPLATE') {
      // 模板任务按原工作流版本重新报价（重新选服），输入与附件沿用原任务
      const last = await this.db.run.findFirst({
        where: { jobId, workflowVersionId: { not: null } },
        orderBy: { runNo: 'desc' },
        include: { workflowVersion: true },
      });
      if (!last?.workflowVersion) throw notFound();
      const deadline = job.deadline && job.deadline.getTime() > Date.now() ? job.deadline : null;
      return this.quote(
        user,
        {
          title: job.title,
          description: job.description,
          mode: 'template',
          workflowId: last.workflowVersion.workflowId,
          workflowVersion: last.workflowVersion.version,
          input: job.input as Record<string, unknown>,
          attachmentIds: job.attachmentIds,
          budgetCredits: budget ?? job.budgetCredits,
          deadline: deadline?.toISOString(),
        },
        jobId,
        persist,
      );
    }
    const item = await this.db.quoteItem.findFirst({
      where: { quote: { runs: { some: { jobId } } } },
      orderBy: { createdAt: 'desc' },
    });
    if (!item) throw notFound();
    const deadline = job.deadline && job.deadline.getTime() > Date.now() ? job.deadline : null;
    return this.quote(
      user,
      {
        title: job.title,
        description: job.description,
        mode: job.mode === 'AGENT' ? 'agent' : 'auto',
        agentId: job.mode === 'AGENT' ? item.agentId : undefined,
        requiredCapabilities: [item.capabilityId],
        input: job.input as Record<string, unknown>,
        attachmentIds: job.attachmentIds,
        budgetCredits: budget ?? job.budgetCredits,
        deadline: deadline?.toISOString(),
      },
      jobId,
      persist,
    );
  }

  private async assertRetryable(
    db: Prisma.TransactionClient | typeof this.db,
    userId: string,
    jobId: string,
  ) {
    const job = await db.job.findUnique({ where: { id: jobId } });
    if (!job || job.ownerId !== userId) throw notFound();
    if (job.status !== 'FAILED' && job.status !== 'CANCELLED')
      throw new AppException(
        ErrorCode.INVALID_STATE,
        job.status === 'REVIEWING'
          ? '待验收的任务请使用验收或重做'
          : '只有失败或已取消的任务可以重新执行',
      );
    return job;
  }

  private async ownAttachments(userId: string, ids: string[]) {
    if (ids.length === 0) return [];
    const rows = await this.db.attachment.findMany({
      where: { id: { in: ids }, ownerId: userId },
      select: { id: true, filename: true },
    });
    if (rows.length !== ids.length) throw invalid('attachmentIds', '附件不存在或不属于当前用户');
    // 保持用户给出的顺序
    return ids.map((id) => rows.find((r) => r.id.toLowerCase() === id.toLowerCase())!);
  }

  // ───────────── 受理（REQ-002） ─────────────

  async create(user: AuthUser, body: CreateJobRequest, key: string): Promise<CreateJobResponse> {
    const hash = sha256(stableStringify(body));
    const result = await this.db.$transaction(
      async (tx) => {
        const replay = await claimIdempotency(tx, user.id, key, hash);
        if (replay.replayed) return { response: replay.body, runId: null };
        const response = await this.accept(tx, user, body);
        await tx.idempotencyRecord.update({
          where: { id: replay.recordId },
          data: { responseStatus: 202, responseBody: response as unknown as Prisma.InputJsonValue },
        });
        return { response, runId: response.runId };
      },
      { maxWait: 5_000, timeout: 20_000 },
    );
    if (result.runId) await this.notify(result.runId);
    return result.response;
  }

  private async accept(
    tx: TransactionClient,
    user: AuthUser,
    body: CreateJobRequest,
  ): Promise<CreateJobResponse> {
    // 锁住报价：同一报价的并发受理串行化
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM quotes WHERE id = ${body.quoteId}::uuid FOR UPDATE`;
    if (locked.length === 0) throw notFound();
    const quote = await tx.quote.findUniqueOrThrow({
      where: { id: body.quoteId },
      include: { items: { include: { agentVersion: true } } },
    });
    if (quote.ownerId !== user.id) throw notFound();
    if (quote.status === 'USED')
      throw new AppException(ErrorCode.CONFLICT, '该报价已被使用，请重新报价');
    if (quote.status === 'EXPIRED' || quote.expiresAt.getTime() <= Date.now())
      throw new AppException(ErrorCode.QUOTE_EXPIRED, '报价已过期，请重新报价');
    if (inputDigestOf(quote) !== quote.inputDigest) throw stale('任务输入与报价不一致，请重新报价');

    // 数据外发确认必须与报价列出的接收方完全一致
    const recipients = quote.dataRecipients as unknown as DataRecipient[];
    const expected = new Set(recipients.map((r) => r.agentId.toLowerCase()));
    const confirmed = new Set(body.confirmedDataRecipients.map((a) => a.toLowerCase()));
    if (expected.size !== confirmed.size || [...expected].some((a) => !confirmed.has(a)))
      throw new AppException(
        ErrorCode.DATA_CONSENT_MISMATCH,
        '确认的数据接收方与报价不一致，请重新确认',
      );
    if (body.budgetCredits < quote.total)
      throw new AppException(ErrorCode.BUDGET_TOO_LOW, '预算低于报价合计', [
        { path: 'budgetCredits', message: `报价合计 ${quote.total} 积分` },
      ]);

    // 版本仍可执行、价格版本与平台费规则未变（不隐式替换服务）
    for (const item of quote.items) {
      const r = await registry.resolveExecutableVersion(tx, item.agentId, {
        version: item.agentVersion.version,
        viewerId: user.id,
      });
      if (!r.ok)
        throw stale(`所选服务当前不可执行（${EXECUTABLE_REASON_LABELS[r.reason]}），请重新报价`);
      if (
        r.value.version.id !== item.agentVersionId ||
        r.value.version.priceVersionId !== item.priceVersionId
      )
        throw stale();
    }
    if ((await pricing.currentFeeRule(tx)).version !== quote.feeRuleVersion) throw stale();

    // 配额（REQ-012）：锁住积分账户，同一用户的受理串行化后再计数
    await tx.$queryRaw`SELECT user_id FROM credit_accounts WHERE user_id = ${user.id}::uuid FOR UPDATE`;
    const active = await tx.job.count({
      where: {
        ownerId: user.id,
        status: { in: [...ACTIVE_JOB_STATUSES] },
        // 结果待核对的不计入（CR 第 3 轮 N-05）
        NOT: { currentRun: { is: { status: 'UNKNOWN_OUTCOME' } } },
      },
    });
    if (active >= JOB_LIMITS.userMaxActiveJobs)
      throw new AppException(
        ErrorCode.QUOTA_EXCEEDED,
        `进行中的任务最多 ${JOB_LIMITS.userMaxActiveJobs} 个，请等待完成后再提交`,
      );
    const today = await tx.run.count({
      where: { job: { ownerId: user.id }, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
    });
    if (today >= JOB_LIMITS.userMaxDailyJobs)
      throw new AppException(
        ErrorCode.QUOTA_EXCEEDED,
        `24 小时内最多受理 ${JOB_LIMITS.userMaxDailyJobs} 个任务`,
      );

    // 任务：新建，或重新执行时回到排队（新 Run，历史保留）
    let jobId: string;
    let runNo = 1;
    if (quote.jobId) {
      const job = await tx.$queryRaw<{ id: string; owner_id: string; status: string }[]>`
        SELECT id, owner_id, status::text FROM jobs WHERE id = ${quote.jobId}::uuid FOR UPDATE`;
      if (!job[0] || job[0].owner_id !== user.id) throw notFound();
      // 重新执行发送的是原任务输入：报价确认的输入、附件与能力必须与原任务一致（CR）
      const orig = await tx.job.findUniqueOrThrow({
        where: { id: quote.jobId },
        include: { subtasks: true },
      });
      const sameCaps = quote.items.every((i) =>
        orig.subtasks.every((s) => s.key !== i.subtaskKey || s.capabilityId === i.capabilityId),
      );
      if (
        stableStringify(orig.input) !== stableStringify(quote.input) ||
        stableStringify(orig.attachmentIds) !== stableStringify(quote.attachmentIds) ||
        !sameCaps
      )
        throw stale('任务输入与重新执行报价不一致，请重新报价');
      if (
        !(await runs.transition(tx, 'job', quote.jobId, 'QUEUED', {
          budgetCredits: body.budgetCredits,
        }))
      )
        throw new AppException(ErrorCode.INVALID_STATE, '任务当前状态不能重新执行');
      jobId = quote.jobId;
      const last = await tx.run.aggregate({ where: { jobId }, _max: { runNo: true } });
      runNo = (last._max.runNo ?? 0) + 1;
    } else {
      const job = await tx.job.create({
        data: {
          ownerId: user.id,
          title: quote.title,
          description: quote.description,
          mode: quote.mode,
          input: quote.input as Prisma.InputJsonValue,
          attachmentIds: quote.attachmentIds,
          budgetCredits: body.budgetCredits,
          quoteId: quote.id,
          deadline: quote.deadline,
        },
      });
      jobId = job.id;
    }

    // 冻结（余额不足由仓储抛出 INSUFFICIENT_CREDITS → 402）
    const runId = randomUUID();
    const { hold } = await credits.hold(
      tx,
      user.id,
      body.budgetCredits,
      { jobId, quoteId: quote.id, runId },
      `job-run:${runId}`,
    );
    // 15：模板任务冻结工作流版本与每个节点的执行定义（服务版本、价格、映射、超时；AT-21）
    const template = quote.workflowVersionId
      ? await tx.workflowVersion.findUniqueOrThrow({ where: { id: quote.workflowVersionId } })
      : null;
    const def: WorkflowDefinition | null = template ? workflows.definitionOf(template) : null;
    const compiled = def ? compileWorkflow(def) : null;
    const timeoutMs = (agentVersion: { limits: unknown; snapshot: unknown }, own?: number) =>
      Math.min(
        agentTimeoutSeconds(agentVersion.limits, agentVersion.snapshot) * 1000,
        own ? own * 1000 : Infinity,
        JOB_LIMITS.maxDeadlineMs,
      );
    const deadlineAt = compiled
      ? new Date(
          Date.now() +
            workflowDeadlineMs(
              compiled,
              (id) => {
                const item = quote.items.find((i) => i.subtaskKey === id)!;
                const node = compiled.agents.find((a) => a.id === id)!;
                return timeoutMs(item.agentVersion, node.data.timeoutSeconds);
              },
              this.env.WORKFLOW_MAX_TIMEOUT_MS,
            ),
        )
      : null;
    if (compiled && compiled.agents.some((a) => !quote.items.some((i) => i.subtaskKey === a.id)))
      throw stale('报价与工作流节点不一致，请重新报价');
    await tx.run.create({
      data: {
        id: runId,
        jobId,
        runNo,
        quoteId: quote.id,
        holdId: hold.id,
        workflowVersionId: template?.id ?? null,
        deadlineAt,
      },
    });
    await tx.job.update({ where: { id: jobId }, data: { currentRunId: runId } });
    await runs.appendRunEvent(tx, runId, 'job.queued', { status: 'QUEUED' });

    const now = new Date();
    for (const item of quote.items) {
      const subtask = await tx.subtask.upsert({
        where: { jobId_key: { jobId, key: item.subtaskKey } },
        create: { jobId, key: item.subtaskKey, capabilityId: item.capabilityId },
        update: {},
      });
      const assignment = await tx.taskAssignment.create({
        data: {
          subtaskId: subtask.id,
          runId,
          quoteItemId: item.id,
          agentId: item.agentId,
          agentVersionId: item.agentVersionId,
          score: item.score,
          reasons: item.reasons as Prisma.InputJsonValue,
          status: 'ACCEPTED',
          acceptedAt: now,
        },
      });
      const wfNode = compiled?.agents.find((a) => a.id === item.subtaskKey);
      if (wfNode) {
        // 模板节点先 PENDING，由编排器按依赖推进到 READY
        await tx.nodeRun.create({
          data: {
            runId,
            nodeKey: item.subtaskKey,
            assignmentId: assignment.id,
            status: 'PENDING',
            definition: {
              label: wfNode.data.label ?? null,
              capabilityId: item.capabilityId,
              agentId: item.agentId,
              agentVersionId: item.agentVersionId,
              agentVersion: item.agentVersion.version,
              priceVersionId: item.priceVersionId,
              serviceCredits: item.serviceCredits,
              inputMapping: wfNode.data.inputMapping,
              required: wfNode.data.required !== false,
              attachments: wfNode.data.attachments === true,
              timeoutSeconds: Math.ceil(
                timeoutMs(item.agentVersion, wfNode.data.timeoutSeconds) / 1000,
              ),
              deps: wfNode.deps,
            } as Prisma.InputJsonValue,
          },
        });
        await runs.appendRunEvent(tx, runId, 'assignment.accepted', { nodeId: item.subtaskKey });
        continue;
      }
      const node = await tx.nodeRun.create({
        data: {
          runId,
          nodeKey: item.subtaskKey,
          assignmentId: assignment.id,
          status: 'READY',
          readyAt: now,
        },
      });
      await runs.appendRunEvent(tx, runId, 'assignment.accepted', { nodeId: item.subtaskKey });
      await runs.appendRunEvent(tx, runId, 'node.ready', { nodeId: item.subtaskKey });
      await runs.enqueueOutbox(
        tx,
        'agent-dispatch',
        { kind: 'dispatch', nodeRunId: node.id },
        `dispatch:${node.id}`,
      );
    }
    // 模板任务交给编排器启动（计算首批 READY）
    if (compiled) await runs.enqueueAdvance(tx, runId, 'start');
    await tx.dataConsent.create({
      data: {
        jobId,
        runId,
        quoteId: quote.id,
        recipients: recipients as unknown as Prisma.InputJsonValue,
        confirmedAt: now,
      },
    });
    await tx.quote.update({ where: { id: quote.id }, data: { status: 'USED', usedAt: now } });
    if (quote.attachmentIds.length > 0)
      await tx.attachment.updateMany({
        where: { id: { in: quote.attachmentIds }, jobId: null },
        data: { jobId },
      });
    await runs.appendRunEvent(tx, runId, 'credit.updated', {
      status: 'HELD',
      credits: body.budgetCredits,
    });
    return {
      jobId,
      runId,
      status: 'QUEUED',
      heldCredits: body.budgetCredits,
      eventsUrl: `/api/v1/runs/${runId}/events`,
    };
  }

  // ───────────── 取消（REQ-009） ─────────────

  async cancel(user: AuthUser, runId: string): Promise<{ runId: string; status: string }> {
    const status = await this.db.$transaction(async (tx) => {
      const run = await runs.lockRun(tx, runId);
      if (!run || run.ownerId !== user.id) throw notFound();
      switch (run.status) {
        case 'QUEUED':
        case 'RETRY_WAIT':
          // 此前尝试可能已被执行时转为结果不明（冻结保持），不按未交付释放（CR 第 2 轮 B-01）
          return (await runs.cancelRun(tx, run)) ?? run.status;
        case 'RUNNING':
        case 'WAITING_EXTERNAL':
          await runs.transition(tx, 'run', run.id, 'CANCEL_REQUESTED', {
            cancelRequestedAt: new Date(),
          });
          await runs.appendRunEvent(tx, run.id, 'run.cancel_requested', {
            message:
              run.status === 'WAITING_EXTERNAL'
                ? '已停止后续调度；服务方可能仍在执行，结果核对完成后取消'
                : '已停止后续调度，等待进行中的请求结束',
          });
          return 'CANCEL_REQUESTED';
        case 'CANCEL_REQUESTED':
          return run.status;
        default:
          throw new AppException(
            ErrorCode.INVALID_STATE,
            run.status === 'UNKNOWN_OUTCOME' ? '结果待核对的任务不能取消' : '任务已结束，不能取消',
          );
      }
    });
    await this.notify(runId);
    return { runId, status };
  }

  /** 事件提交后发布通知（14 SSE 订阅）；失败不影响业务（客户端可按序号补拉）。 */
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

function invalid(path: string, message: string) {
  return new AppException(ErrorCode.VALIDATION_FAILED, message, [{ path, message }]);
}

function noMatch(filtered: Partial<Record<MatchFilterReason, number>>, complete: boolean) {
  const details: ErrorDetail[] = Object.entries(filtered).map(([reason, n]) => ({
    path: `filtered.${reason}`,
    message: `${MATCH_FILTER_REASON_LABELS[reason as MatchFilterReason]}：${n} 个`,
  }));
  if (!complete) details.push({ path: 'complete', message: '候选池未扫描完整，可稍后重试' });
  return new AppException(ErrorCode.NO_MATCHING_AGENT, '没有满足条件的服务', details);
}

function nameOf(snapshot: unknown, fallback: string): string {
  const n = (snapshot as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n ? n : fallback;
}

type Claim<T = CreateJobResponse> =
  { replayed: true; body: T; responseStatus: number } | { replayed: false; recordId: string };

/**
 * 幂等（REQ-002.04）：键按用户与作用域隔离，24 小时有效。插入与业务写入同事务：
 * 并发同键的插入在唯一索引上等待前者提交，之后读到记录并返回首次响应；前者回滚则由后者执行。
 */
async function claimIdempotency<T = CreateJobResponse>(
  tx: TransactionClient,
  userId: string,
  key: string,
  hash: string,
  scope: string = IDEMPOTENCY_SCOPE,
): Promise<Claim<T>> {
  // 过期记录，以及旧版本遗留的“处理中”记录（现在认领与响应同事务提交，已提交的不会是 0）一并清理（R4-04）
  await tx.idempotencyRecord.deleteMany({
    where: { userId, scope, key, OR: [{ expiresAt: { lte: new Date() } }, { responseStatus: 0 }] },
  });
  const expiresAt = new Date(Date.now() + JOB_LIMITS.idempotencyTtlMs);
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO idempotency_records
      (id, user_id, scope, key, request_hash, response_status, response_body, expires_at)
    VALUES (gen_random_uuid(), ${userId}::uuid, ${scope}, ${key}, ${hash}, 0, '{}'::jsonb, ${expiresAt})
    ON CONFLICT (user_id, scope, key) DO NOTHING
    RETURNING id`;
  if (inserted[0]) return { replayed: false, recordId: inserted[0].id };
  const rec = await tx.idempotencyRecord.findUnique({
    where: { userId_scope_key: { userId, scope, key } },
  });
  if (!rec) throw new AppException(ErrorCode.CONFLICT, '请求正在处理，请稍后重试');
  if (rec.requestHash !== hash)
    throw new AppException(ErrorCode.IDEMPOTENCY_CONFLICT, '幂等键已用于不同的请求');
  return {
    replayed: true,
    body: rec.responseBody as unknown as T,
    responseStatus: rec.responseStatus,
  };
}
