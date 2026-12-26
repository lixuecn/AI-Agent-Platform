import { randomUUID } from 'node:crypto';
import {
  EXECUTABLE_REASON_LABELS,
  platformFeeOf,
  REWARD_RATIO_BPS,
  type ReviewCaseStatus,
  rewardPointsOf,
} from '@agent-studio/contracts';
import type { Prisma, ReviewCase } from '../generated/prisma/client';
import { AcceptanceError, CreditsError } from '../errors';
import { hold as holdCredits, release, settleItems } from './credits';
import type { Db, TransactionClient } from './db';
import { resolveExecutableVersion } from './registry';
import { grantRewards } from './rewards';
import { appendRunEvent, enqueueAdvance, enqueueOutbox, transition } from './runs';

/**
 * 成果验收、重做与人工处理（16 DES-001 / DES-002）。API（用户验收）与 18（人工处理）共用。
 * 所有入口先锁任务行（`lockJob`）：同一任务的验收、拒绝、重做、人工处理与超期转人工串行化；
 * 冻结行在结算/释放时再锁（顺序固定为 任务 → 冻结），与 Worker 的 Run → 任务 → 冻结 不构成环。
 */

type Tx = TransactionClient;
const now = () => new Date();

/** Run 已结束、可以验收的状态（工作流失败/取消时只有部分交付才会进入待验收） */
const REVIEWABLE_RUN = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
/** 处理单仍待处理（用户可验收；OPEN 时用户可重做） */
const OPEN_CASE: ReviewCaseStatus[] = ['OPEN', 'MANUAL'];

export interface LockedJob {
  id: string;
  ownerId: string;
  status: string;
  currentRunId: string | null;
  partialDelivery: boolean;
  reviewingAt: Date | null;
}

/** 锁住任务行（FOR UPDATE）；不存在返回 null。 */
export async function lockJob(tx: Tx, jobId: string): Promise<LockedJob | null> {
  const rows = await tx.$queryRaw<LockedJob[]>`
    SELECT id, owner_id AS "ownerId", status::text AS status, current_run_id AS "currentRunId",
           partial_delivery AS "partialDelivery", reviewing_at AS "reviewingAt"
    FROM jobs WHERE id = ${jobId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

// ───────────── 交付项与结算金额 ─────────────

export interface RunItem {
  nodeRunId: string;
  nodeKey: string;
  label: string | null;
  quoteItemId: string;
  agentId: string;
  agentVersionId: string;
  serviceCredits: number;
  invocationId: string | null;
  /** 已交付：节点成功（产物已入库，14） */
  delivered: boolean;
  /** 21：报价项修订号（> 0 表示故障切换后的服务，按实际交付的服务价格结算） */
  revision: number;
}

/** Run 的全部服务项与是否已交付（单节点与工作流统一按 NodeRun → 分配 → 报价项计算）。 */
export async function runItems(db: Db, runId: string): Promise<RunItem[]> {
  const nodes = await db.nodeRun.findMany({
    where: { runId },
    orderBy: [{ createdAt: 'asc' }, { nodeKey: 'asc' }],
    select: {
      id: true,
      nodeKey: true,
      status: true,
      definition: true,
      invocation: { select: { id: true } },
      assignment: {
        select: {
          quoteItemId: true,
          agentId: true,
          agentVersionId: true,
          quoteItem: { select: { serviceCredits: true, revision: true } },
        },
      },
    },
  });
  return nodes.map((n) => ({
    nodeRunId: n.id,
    nodeKey: n.nodeKey,
    label: ((n.definition ?? {}) as { label?: string | null }).label ?? null,
    quoteItemId: n.assignment.quoteItemId,
    agentId: n.assignment.agentId,
    agentVersionId: n.assignment.agentVersionId,
    serviceCredits: n.assignment.quoteItem.serviceCredits,
    invocationId: n.invocation?.id ?? null,
    delivered: n.status === 'SUCCEEDED',
    revision: n.assignment.quoteItem.revision,
  }));
}

export interface Settlement {
  items: RunItem[];
  delivered: RunItem[];
  serviceCredits: number;
  platformFee: number;
  /** 结算额 = 已交付服务费 + 对应平台费 */
  total: number;
}

/**
 * 验收结算金额（REQ-001 / REQ-002，PRD FR-14）：未交付的服务不收费；
 * 全部交付且未切换服务时按报价快照的平台费；部分交付或有节点切换过服务（21：按实际交付的服务价格）时，
 * 按报价时的费率规则对已交付小计重新计算平台费。
 */
export async function settlementOf(
  db: Db,
  run: { id: string; quoteId: string },
): Promise<Settlement> {
  const items = await runItems(db, run.id);
  const delivered = items.filter((i) => i.delivered);
  const quote = await db.quote.findUniqueOrThrow({
    where: { id: run.quoteId },
    select: { platformFee: true, feeRuleVersion: true },
  });
  const serviceCredits = delivered.reduce((s, i) => s + i.serviceCredits, 0);
  let platformFee: number;
  if (serviceCredits === 0) platformFee = 0;
  else if (delivered.length === items.length && items.every((i) => i.revision === 0))
    platformFee = quote.platformFee;
  else {
    const rule = await db.platformFeeRule.findUnique({ where: { version: quote.feeRuleVersion } });
    if (!rule) throw new CreditsError('PRICE_NOT_CONFIGURED', '报价使用的平台费规则不存在');
    platformFee = platformFeeOf(serviceCredits, rule);
  }
  return { items, delivered, serviceCredits, platformFee, total: serviceCredits + platformFee };
}

// ───────────── 处理单 ─────────────

export function caseOfRun(db: Db, runId: string): Promise<ReviewCase | null> {
  return db.reviewCase.findUnique({ where: { runId } });
}

/** 已使用的重做次数：任务下创建过新 Run 的处理单数（用户重做与人工批准都计入）。 */
export function redoCount(db: Db, jobId: string): Promise<number> {
  return db.reviewCase.count({ where: { jobId, newRunId: { not: null } } });
}

interface ReviewContext {
  job: LockedJob;
  run: { id: string; quoteId: string; holdId: string; status: string; jobId: string };
}

/** 任务待验收且当前 Run 已结束：返回当前 Run。 */
async function reviewContext(tx: Tx, job: LockedJob): Promise<ReviewContext> {
  if (job.status !== 'REVIEWING' || !job.currentRunId)
    throw new AcceptanceError('INVALID_STATE', '任务不在待验收状态');
  const run = await tx.run.findUniqueOrThrow({
    where: { id: job.currentRunId },
    select: { id: true, quoteId: true, holdId: true, status: true, jobId: true },
  });
  if (!REVIEWABLE_RUN.includes(run.status))
    throw new AcceptanceError('INVALID_STATE', '当前执行尚未结束，不能验收');
  return { job, run };
}

async function closeCase(
  tx: Tx,
  runId: string,
  status: ReviewCaseStatus,
  data: Prisma.ReviewCaseUncheckedUpdateManyInput = {},
): Promise<void> {
  await tx.reviewCase.updateMany({
    where: { runId, status: { in: OPEN_CASE } },
    data: { status, ...data },
  });
}

// ───────────── 验收通过 / 按交付结算 ─────────────

export interface SettleResult {
  runId: string;
  settledCredits: number;
  releasedCredits: number;
}

/**
 * 验收通过（REQ-001）或人工按交付结算（REQ-003.03）：同一事务内
 * 按已交付报价项结算（11 settleItems：服务费 + 对应平台费，余量释放）→ 每个已交付付费项发放奖励（11 grantRewards）
 * → 任务 COMPLETED → 事件 → 投递 settlement 对账。调用方已持有任务行锁。
 */
export async function settleReview(
  tx: Tx,
  job: LockedJob,
  opts: { caseStatus: 'ACCEPTED' | 'SETTLED'; handledBy?: string | null; note?: string | null },
): Promise<SettleResult> {
  const { run } = await reviewContext(tx, job);
  const s = await settlementOf(tx, run);
  const { hold } = await settleItems(tx, run.holdId, {
    items: s.delivered.map((i) => ({ quoteItemId: i.quoteItemId, amount: i.serviceCredits })),
    platformFee: s.platformFee,
    businessKey: `accept:${run.id}`,
  });
  await grantRewards(
    tx,
    s.delivered.map((i) => ({
      quoteItemId: i.quoteItemId,
      agentVersionId: i.agentVersionId,
      serviceCredits: i.serviceCredits,
      jobId: job.id,
      invocationId: i.invocationId,
    })),
  );
  if (!(await transition(tx, 'job', job.id, 'COMPLETED', { completedAt: now() })))
    throw new AcceptanceError('INVALID_STATE', '任务不在待验收状态');
  await closeCase(tx, run.id, opts.caseStatus, {
    handledBy: opts.handledBy ?? null,
    handledAt: opts.handledBy ? now() : null,
    note: opts.note ?? null,
  });
  const settled = hold.consumed ?? 0;
  const released = hold.amount - settled;
  await appendRunEvent(tx, run.id, 'job.completed', {
    status: 'COMPLETED',
    credits: settled,
    releasedCredits: released,
  });
  await appendRunEvent(tx, run.id, 'credit.updated', { status: hold.status, credits: settled });
  await enqueueOutbox(
    tx,
    'settlement',
    { kind: 'reconcile', jobId: job.id },
    `settlement:${job.id}`,
  );
  return { runId: run.id, settledCredits: settled, releasedCredits: released };
}

// ───────────── 人工全额退还 ─────────────

/**
 * 人工全额退还（REQ-003.03）：冻结全部释放（平台/服务方承担）、不发奖励；任务关闭为 FAILED（未计费）。
 * 调用方已持有任务行锁。
 */
export async function refundReview(
  tx: Tx,
  job: LockedJob,
  opts: { handledBy: string; note?: string | null },
): Promise<SettleResult> {
  const { run } = await reviewContext(tx, job);
  const h = await release(tx, run.holdId, { consumed: 0, reason: 'REFUNDED' });
  if (h.status !== 'RELEASED' || (h.consumed ?? 0) !== 0)
    throw new AcceptanceError('CONFLICT', '冻结已被处理，不能全额退还');
  if (!(await transition(tx, 'job', job.id, 'FAILED')))
    throw new AcceptanceError('INVALID_STATE', '任务不在待验收状态');
  await closeCase(tx, run.id, 'REFUNDED', {
    handledBy: opts.handledBy,
    handledAt: now(),
    note: opts.note ?? null,
  });
  await appendRunEvent(tx, run.id, 'job.closed', { status: 'FAILED', releasedCredits: h.amount });
  await appendRunEvent(tx, run.id, 'credit.updated', { status: h.status, credits: 0 });
  return { runId: run.id, settledCredits: 0, releasedCredits: h.amount };
}

// ───────────── 拒绝 ─────────────

/**
 * 拒绝（REQ-003.01）：记录原因与期望（写入后不可修改）；任务保持待验收。
 * 已用满重做次数 → 处理单直接进入人工处理队列（MANUAL），否则用户可直接重做（OPEN）。
 * 超期已转人工（OVERDUE）的任务被用户拒绝时，处理单改记为拒绝。
 */
export async function rejectReview(
  tx: Tx,
  job: LockedJob,
  input: { reason: string; expectation?: string | null; maxRedo: number },
): Promise<ReviewCase> {
  const { run } = await reviewContext(tx, job);
  const existing = await caseOfRun(tx, run.id);
  if (existing && existing.kind === 'REJECTED')
    throw new AcceptanceError('CONFLICT', '本次交付已拒绝，不能重复提交');
  if (existing && !OPEN_CASE.includes(existing.status))
    throw new AcceptanceError('INVALID_STATE', '本次交付已处理');
  const used = await redoCount(tx, job.id);
  const overLimit = used >= input.maxRedo;
  const data = {
    kind: 'REJECTED' as const,
    status: (overLimit ? 'MANUAL' : 'OPEN') as ReviewCaseStatus,
    reason: input.reason,
    expectation: input.expectation?.trim() || null,
    overLimit,
    escalatedAt: overLimit ? now() : (existing?.escalatedAt ?? null),
  };
  const saved = existing
    ? await tx.reviewCase.update({ where: { id: existing.id }, data })
    : await tx.reviewCase.create({ data: { ...data, jobId: job.id, runId: run.id } });
  await appendRunEvent(tx, run.id, 'job.rejected', {
    status: saved.status,
    count: used,
  });
  return saved;
}

// ───────────── 超期转人工（REQ-004） ─────────────

/** 待验收超期：没有处理单则建 OVERDUE 处理单进入人工队列，已拒绝待重做的转人工。冻结不变。 */
export async function escalateOverdue(tx: Tx, job: LockedJob): Promise<boolean> {
  if (job.status !== 'REVIEWING' || !job.currentRunId) return false;
  const existing = await caseOfRun(tx, job.currentRunId);
  if (!existing) {
    await tx.reviewCase.create({
      data: {
        jobId: job.id,
        runId: job.currentRunId,
        kind: 'OVERDUE',
        status: 'MANUAL',
        escalatedAt: now(),
      },
    });
    return true;
  }
  if (existing.status !== 'OPEN') return false;
  await tx.reviewCase.update({
    where: { id: existing.id },
    data: { status: 'MANUAL', escalatedAt: now() },
  });
  return true;
}

// ───────────── 重做 ─────────────

/**
 * 重做前复核（用户重做与人工批准重做共用，CR I-03）：原执行定义中的每个服务版本仍可执行且仍是同一版本。
 * 不可执行时返回面向用户的原因，可执行返回 null。
 */
export async function redoBlockedReason(
  db: Db,
  runId: string,
  viewerId: string,
): Promise<string | null> {
  // 21：只复核当前生效的分配（故障切换中被替换的原服务不再参与重做，CR21 S-04）
  const assignments = await db.taskAssignment.findMany({
    where: { runId, status: { not: 'REPLACED' } },
    select: { agentId: true, agentVersion: { select: { id: true, version: true } } },
  });
  for (const a of assignments) {
    const r = await resolveExecutableVersion(db, a.agentId, {
      version: a.agentVersion.version,
      viewerId,
    });
    if (!r.ok) return EXECUTABLE_REASON_LABELS[r.reason];
    if (r.value.version.id !== a.agentVersion.id) return '服务版本已变化';
  }
  return null;
}

/**
 * 重做的冻结金额：原报价合计（REQ-003.02）。冻结至少 1 积分（03 冻结金额 ≥ 1），
 * 免费服务的重做冻结 1 积分，验收时按交付结算为 0、全部释放。
 */
export function redoCreditsOf(quoteTotal: number): number {
  return Math.max(quoteTotal, 1);
}

/**
 * 重做沿用的报价合计（21 CR21 S-04）：没有节点切换过服务时为原报价合计；切换过的按各节点当前生效的报价项
 * （实际交付服务的价格）加报价时费率重算的平台费，避免更贵的替代服务重做时冻结不足。
 */
export async function redoQuoteTotal(db: Db, run: { id: string; quoteId: string }): Promise<number> {
  const items = await runItems(db, run.id);
  const quote = await db.quote.findUniqueOrThrow({
    where: { id: run.quoteId },
    select: { total: true, feeRuleVersion: true },
  });
  if (items.every((i) => i.revision === 0)) return quote.total;
  const service = items.reduce((s, i) => s + i.serviceCredits, 0);
  const rule = await db.platformFeeRule.findUnique({ where: { version: quote.feeRuleVersion } });
  if (!rule) throw new CreditsError('PRICE_NOT_CONFIGURED', '报价使用的平台费规则不存在');
  return service + platformFeeOf(service, rule);
}

export interface RedoResult {
  runId: string;
  heldCredits: number;
}

/**
 * 重做（REQ-003.02）：沿用原执行定义（同一报价快照：同一 Agent 版本与价格；模板沿用冻结的节点定义）
 * 创建新 Run 与新冻结（金额 = 原报价合计）；原 Run 的冻结按“未验收、未交付”全额释放（待确认 1）。
 * 原 Run、调用与产物保留。任务回到排队。调用方已持有任务行锁，并已校验处理单。
 */
export async function createRedoRun(
  tx: Tx,
  job: LockedJob,
  opts: { caseId: string; handledBy?: string | null; note?: string | null },
): Promise<RedoResult> {
  const { run: old } = await reviewContext(tx, job);
  const oldRun = await tx.run.findUniqueOrThrow({
    where: { id: old.id },
    include: {
      quote: { select: { id: true, total: true } },
      consent: true,
      // 21：按节点当前生效的分配重建（被替换的原分配不复制，否则同一子任务重复建分配，CR21 S-04）
      assignments: {
        where: { status: { not: 'REPLACED' } },
        include: { subtask: true, nodeRuns: true },
      },
    },
  });
  // 原冻结释放（未验收的交付不收费），再冻结新 Run：余额只需覆盖一份报价
  const released = await release(tx, oldRun.holdId, { consumed: 0, reason: 'REDO' });
  if (released.status !== 'RELEASED')
    throw new AcceptanceError('CONFLICT', '原冻结已被处理，不能重做');
  await appendRunEvent(tx, oldRun.id, 'credit.updated', {
    status: released.status,
    credits: released.amount,
  });

  const runId = randomUUID();
  const amount = redoCreditsOf(await redoQuoteTotal(tx, oldRun));
  const last = await tx.run.aggregate({ where: { jobId: job.id }, _max: { runNo: true } });
  const { hold: held } = await holdCredits(
    tx,
    job.ownerId,
    amount,
    { jobId: job.id, quoteId: oldRun.quoteId, runId },
    `job-run:${runId}`,
  );
  // 模板 Run：总期限按原 Run 的时长重新起算（受理时冻结的期限不可修改，新 Run 有自己的期限）
  const deadlineAt =
    oldRun.deadlineAt !== null
      ? new Date(Date.now() + (oldRun.deadlineAt.getTime() - oldRun.createdAt.getTime()))
      : null;
  await tx.run.create({
    data: {
      id: runId,
      jobId: job.id,
      runNo: (last._max.runNo ?? 0) + 1,
      quoteId: oldRun.quoteId,
      holdId: held.id,
      workflowVersionId: oldRun.workflowVersionId,
      deadlineAt,
    },
  });
  if (
    !(await transition(tx, 'job', job.id, 'QUEUED', {
      currentRunId: runId,
      reviewingAt: null,
      reviewRemindedAt: null,
      partialDelivery: false,
    }))
  )
    throw new AcceptanceError('INVALID_STATE', '任务不在待验收状态');
  await appendRunEvent(tx, runId, 'job.queued', { status: 'QUEUED' });

  const at = now();
  const template = oldRun.workflowVersionId !== null;
  for (const a of oldRun.assignments) {
    const assignment = await tx.taskAssignment.create({
      data: {
        subtaskId: a.subtaskId,
        runId,
        quoteItemId: a.quoteItemId,
        agentId: a.agentId,
        agentVersionId: a.agentVersionId,
        score: a.score,
        reasons: a.reasons as Prisma.InputJsonValue,
        status: 'ACCEPTED',
        acceptedAt: at,
      },
    });
    const prev = a.nodeRuns[0];
    const nodeKey = prev?.nodeKey ?? a.subtask.key;
    if (template) {
      // 沿用冻结的节点执行定义（服务版本、价格、映射、超时；AT-21）
      await tx.nodeRun.create({
        data: {
          runId,
          nodeKey,
          assignmentId: assignment.id,
          status: 'PENDING',
          definition: (prev?.definition ?? undefined) as Prisma.InputJsonValue | undefined,
        },
      });
      await appendRunEvent(tx, runId, 'assignment.accepted', { nodeId: nodeKey });
      continue;
    }
    const node = await tx.nodeRun.create({
      data: { runId, nodeKey, assignmentId: assignment.id, status: 'READY', readyAt: at },
    });
    await appendRunEvent(tx, runId, 'assignment.accepted', { nodeId: nodeKey });
    await appendRunEvent(tx, runId, 'node.ready', { nodeId: nodeKey });
    await enqueueOutbox(
      tx,
      'agent-dispatch',
      { kind: 'dispatch', nodeRunId: node.id },
      `dispatch:${node.id}`,
    );
  }
  if (template) await enqueueAdvance(tx, runId, 'start');
  if (oldRun.consent)
    await tx.dataConsent.create({
      data: {
        jobId: job.id,
        runId,
        quoteId: oldRun.quoteId,
        recipients: oldRun.consent.recipients as Prisma.InputJsonValue,
        confirmedAt: at,
      },
    });
  await appendRunEvent(tx, runId, 'credit.updated', { status: 'HELD', credits: amount });
  await appendRunEvent(tx, oldRun.id, 'job.redo', { runId });
  await tx.reviewCase.update({
    where: { id: opts.caseId },
    data: {
      status: 'REDONE',
      newRunId: runId,
      ...(opts.handledBy
        ? { handledBy: opts.handledBy, handledAt: at, note: opts.note ?? null }
        : {}),
    },
  });
  return { runId, heldCredits: amount };
}

// ───────────── 人工处理（REQ-003.03，供 18 调用） ─────────────

const DONE_BY_ACTION = { redo: 'REDONE', settle: 'SETTLED', refund: 'REFUNDED' } as const;

export interface ManualResult {
  caseId: string;
  status: ReviewCaseStatus;
  runId: string | null;
  /** 同一处理单重复处理：只生效一次，重复请求返回已有结果 */
  replayed: boolean;
}

/**
 * 人工处理：批准重做 / 按已交付结算完成 / 全额退还完成。同一处理单重复处理只生效一次：
 * 已按同一动作处理过返回 replayed，已按其他动作处理过返回冲突。审计由调用方在同一事务内写入。
 */
export async function handleCase(
  tx: Tx,
  caseId: string,
  action: keyof typeof DONE_BY_ACTION,
  opts: { handledBy: string; note?: string | null },
): Promise<ManualResult> {
  const found = await tx.reviewCase.findUnique({ where: { id: caseId }, select: { jobId: true } });
  if (!found) throw new AcceptanceError('NOT_FOUND', '处理单不存在');
  const job = await lockJob(tx, found.jobId);
  const c = await tx.reviewCase.findUniqueOrThrow({ where: { id: caseId } });
  const done = DONE_BY_ACTION[action];
  if (!OPEN_CASE.includes(c.status)) {
    if (c.status === done) return { caseId, status: c.status, runId: c.newRunId, replayed: true };
    throw new AcceptanceError('CONFLICT', '处理单已按其他方式处理');
  }
  if (!job || job.currentRunId !== c.runId)
    throw new AcceptanceError('INVALID_STATE', '处理单不是任务当前的交付');
  if (action === 'redo') {
    // 原服务不可执行时不创建注定失败的 Run：处理单保持待处理，旧冻结不动
    const blocked = await redoBlockedReason(tx, c.runId, job.ownerId);
    if (blocked)
      throw new AcceptanceError(
        'INVALID_STATE',
        `原服务当前不可执行（${blocked}），不能按原定义重做`,
      );
    const r = await createRedoRun(tx, job, { caseId, ...opts });
    return { caseId, status: 'REDONE', runId: r.runId, replayed: false };
  }
  if (action === 'settle') await settleReview(tx, job, { caseStatus: 'SETTLED', ...opts });
  else await refundReview(tx, job, opts);
  return { caseId, status: done, runId: null, replayed: false };
}

/** 人工处理队列（18 展示）：超限拒绝与超期待验收，按进入队列时间排序。 */
export function manualQueue(db: Db, opts: { take?: number } = {}) {
  return db.reviewCase.findMany({
    where: { status: 'MANUAL' },
    orderBy: [{ escalatedAt: 'asc' }, { createdAt: 'asc' }],
    take: opts.take ?? 100,
    include: { job: { select: { id: true, title: true, ownerId: true } } },
  });
}

// ───────────── 对账（16 TASK-001.01，承接 11 TASK-004.02） ─────────────

export interface SettlementDiff {
  kind: 'SETTLEMENT_AMOUNT' | 'SETTLEMENT_ITEMS' | 'REWARD_MISSING' | 'REWARD_DUPLICATE';
  jobId: string | null;
  holdId?: string;
  quoteItemId?: string;
  detail: Record<string, unknown>;
}

/**
 * 结算与奖励一致性检查：
 * - SETTLED 冻结（及零金额结算的 RELEASED 冻结）：服务费、平台费与消费额等于按该 Run 交付与报价独立计算的应收额，结算明细恰为（不重复的）已交付报价项；
 * - COMPLETED 任务：当前 Run 每个已交付的付费项（奖励点数 > 0）恰有一条奖励发放流水。
 * `jobId` 限定只检查一个任务（settlement 队列在验收后调用）。
 */
export async function reconcileSettlements(
  db: Db,
  opts: { jobId?: string; ratioBps?: number } = {},
): Promise<SettlementDiff[]> {
  const diffs: SettlementDiff[] = [];
  const holds = await db.creditHold.findMany({
    // 零金额结算（全部交付项免费）冻结记为 RELEASED，但带结算业务键与明细，同样核对（CR R2-S03）
    where: {
      OR: [{ status: 'SETTLED' }, { status: 'RELEASED', settlementKey: { not: null } }],
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
    },
    select: {
      id: true,
      jobId: true,
      runId: true,
      consumed: true,
      platformFee: true,
      settlementItems: true,
    },
  });
  for (const h of holds) {
    const items = (h.settlementItems ?? []) as { quoteItemId: string; amount: number }[];
    const service = items.reduce((sum, i) => sum + i.amount, 0);
    const run = h.runId
      ? await db.run.findUnique({ where: { id: h.runId }, select: { id: true, quoteId: true } })
      : null;
    if (!run) {
      // 非任务冻结（无 Run）：只检查内部一致
      if ((h.consumed ?? 0) !== service + (h.platformFee ?? 0))
        diffs.push({
          kind: 'SETTLEMENT_AMOUNT',
          jobId: h.jobId,
          holdId: h.id,
          detail: { consumed: h.consumed, service, platformFee: h.platformFee },
        });
      continue;
    }
    // 应收金额按该 Run 的交付与报价独立计算（CR I-05：平台费与消费额同时错误也能发现）
    const want = await settlementOf(db, run);
    if (
      (h.consumed ?? 0) !== want.total ||
      (h.platformFee ?? 0) !== want.platformFee ||
      service !== want.serviceCredits
    )
      diffs.push({
        kind: 'SETTLEMENT_AMOUNT',
        jobId: h.jobId,
        holdId: h.id,
        detail: {
          consumed: h.consumed,
          platformFee: h.platformFee,
          service,
          expected: {
            total: want.total,
            platformFee: want.platformFee,
            serviceCredits: want.serviceCredits,
          },
        },
      });
    const ids = items.map((i) => i.quoteItemId.toLowerCase());
    const expected = new Map(
      want.delivered.map((d) => [d.quoteItemId.toLowerCase(), d.serviceCredits]),
    );
    const same =
      new Set(ids).size === ids.length &&
      ids.length === expected.size &&
      items.every((i) => expected.get(i.quoteItemId.toLowerCase()) === i.amount);
    if (!same)
      diffs.push({
        kind: 'SETTLEMENT_ITEMS',
        jobId: h.jobId,
        holdId: h.id,
        detail: { delivered: [...expected.keys()].sort(), settled: [...ids].sort() },
      });
  }
  const jobs = await db.job.findMany({
    where: { status: 'COMPLETED', ...(opts.jobId ? { id: opts.jobId } : {}) },
    select: { id: true, currentRunId: true },
  });
  for (const j of jobs) {
    if (!j.currentRunId) continue;
    const delivered = (await runItems(db, j.currentRunId)).filter(
      (i) => i.delivered && rewardPointsOf(i.serviceCredits, opts.ratioBps ?? REWARD_RATIO_BPS) > 0,
    );
    if (delivered.length === 0) continue;
    const grants = await db.developerRewardLedger.groupBy({
      by: ['quoteItemId'],
      where: { type: 'GRANT', quoteItemId: { in: delivered.map((d) => d.quoteItemId) } },
      _count: { _all: true },
    });
    const count = new Map(grants.map((g) => [g.quoteItemId, g._count._all]));
    for (const d of delivered) {
      const n = count.get(d.quoteItemId) ?? 0;
      if (n !== 1)
        diffs.push({
          kind: n === 0 ? 'REWARD_MISSING' : 'REWARD_DUPLICATE',
          jobId: j.id,
          quoteItemId: d.quoteItemId,
          detail: { grants: n, serviceCredits: d.serviceCredits },
        });
    }
  }
  return diffs;
}

/** 差异写入对账告警（18 展示）：同一差异只记一条。返回新增条数。 */
export async function recordReconcileAlerts(db: Db, diffs: SettlementDiff[]): Promise<number> {
  if (diffs.length === 0) return 0;
  const { count } = await db.reconcileAlert.createMany({
    data: diffs.map((d) => ({
      kind: d.kind,
      businessKey: `${d.kind}:${d.holdId ?? d.quoteItemId ?? d.jobId}`,
      detail: { jobId: d.jobId, holdId: d.holdId, quoteItemId: d.quoteItemId, ...d.detail },
    })),
    skipDuplicates: true,
  });
  return count;
}
