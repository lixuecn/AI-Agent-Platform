import {
  type CallOutcomeKind,
  outcomeKindOf,
  type OutboxTopic,
  type RunEventPayload,
  runEventPayloadSchema,
  type NodeRunStatus,
  type RunEventType,
  sourcesOf,
  type StateMachineName,
} from '@agent-studio/contracts';
import type { Prisma } from '../generated/prisma/client';
import { release } from './credits';
import type { Db, TransactionClient } from './db';

/**
 * 13 运行状态推进（DES-002、DES-008）。所有状态变更：
 * 1. 先锁住 Run 行（`lockRun`）：API 取消与 Worker 写结果在同一 Run 上串行化；
 * 2. 用条件更新（WHERE status IN 允许的来源）推进状态，来源由 contracts 的转移表计算，规则单处定义；
 * 3. 同事务追加 Run 事件（序号在 runs 行上原子递增）与 Outbox。
 * 数据库触发器另外保证终态不可逆。
 */

type Tx = TransactionClient;

const MODELS = {
  job: 'job',
  run: 'run',
  nodeRun: 'nodeRun',
  invocation: 'agentInvocation',
  assignment: 'taskAssignment',
} as const;

/**
 * 条件状态转移：只有当前状态能按转移表转到 `to` 时才更新；返回是否生效。
 * `where` 可附加条件（如调用的 fencing token）。
 */
export async function transition(
  tx: Db,
  machine: StateMachineName,
  id: string,
  to: string,
  data: Record<string, unknown> = {},
  where: Record<string, unknown> = {},
): Promise<boolean> {
  const from = sourcesOf(machine, to);
  if (from.length === 0) throw new Error(`${machine} 没有能转到 ${to} 的状态`);
  const delegate = (
    tx as unknown as Record<string, { updateMany: (a: unknown) => Promise<{ count: number }> }>
  )[MODELS[machine]]!;
  const { count } = await delegate.updateMany({
    where: { id, status: { in: from }, AND: [where] },
    data: { status: to, ...data },
  });
  // 21：调用的首次终态（成功 / 失败 / 结果不明）在同一事务内记入熔断结果（单一入口，任何路径都不会漏记，CR21 S-05）
  if (count === 1 && machine === 'invocation' && OUTCOME_STATUSES.includes(to as never)) {
    const inv = await (tx as Tx).agentInvocation.findUnique({
      where: { id },
      select: { agentId: true },
    });
    if (inv)
      await recordCallOutcome(tx, {
        invocationId: id,
        agentId: inv.agentId,
        status: to as (typeof OUTCOME_STATUSES)[number],
        code: typeof data.errorCode === 'string' ? data.errorCode : null,
      });
  }
  return count === 1;
}

const OUTCOME_STATUSES = ['SUCCEEDED', 'FAILED', 'UNKNOWN'] as const;

/**
 * 21 记录调用终态对熔断的意义（D-08）：每个调用只记一次（首次终态为准，例如结果不明后又被核对为成功，
 * 仍按“结果不明”计入）。计入的结果、或占用探测资格的调用结束时同事务投递一次 agent-breaker 评估。
 * 由 transition 在调用转为终态时自动调用；批量更新调用状态的路径需自行调用。
 */
export async function recordCallOutcome(
  tx: Db,
  o: {
    invocationId: string;
    agentId: string;
    status: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
    code?: string | null;
  },
): Promise<CallOutcomeKind> {
  const kind = outcomeKindOf(o.status, o.code);
  const { count } = await tx.agentCallOutcome.createMany({
    data: [
      {
        invocationId: o.invocationId,
        agentId: o.agentId,
        kind,
        code: o.code ?? null,
        observedAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) return kind;
  const isProbe =
    kind === 'IGNORED' &&
    (await tx.agentBreaker.count({
      where: { agentId: o.agentId, probeInvocationId: o.invocationId },
    })) > 0;
  if (kind !== 'IGNORED' || isProbe)
    await enqueueOutbox(
      tx,
      'agent-breaker',
      { kind: 'breaker', agentId: o.agentId },
      `breaker:${o.invocationId}`,
    );
  return kind;
}

export interface LockedRun {
  id: string;
  jobId: string;
  holdId: string;
  status: string;
  ownerId: string;
  /** 15：模板任务冻结的工作流版本；单服务任务为 null */
  workflowVersionId?: string | null;
  /** 15：模板任务失败中（必需节点已失败或总期限已到，Run 仍在等待进行中的调用）时记录的原因 */
  errorCode?: string | null;
  /** 15：模板任务的总期限（受理时冻结） */
  deadlineAt?: Date | null;
  /** 13：请求取消的时刻（取消中转入结果不明时据此识别取消来源，18 CR S-01） */
  cancelRequestedAt?: Date | null;
}

/** 锁住 Run 行（FOR UPDATE）并返回当前状态；不存在返回 null。 */
export async function lockRun(tx: Tx, runId: string): Promise<LockedRun | null> {
  const rows = await tx.$queryRaw<LockedRun[]>`
    SELECT r.id, r.job_id AS "jobId", r.hold_id AS "holdId", r.status::text AS status,
           j.owner_id AS "ownerId", r.workflow_version_id AS "workflowVersionId",
           r.error_code AS "errorCode", r.deadline_at AS "deadlineAt",
           r.cancel_requested_at AS "cancelRequestedAt"
    FROM runs r JOIN jobs j ON j.id = r.job_id
    WHERE r.id = ${runId}::uuid
    FOR UPDATE OF r`;
  return rows[0] ?? null;
}

/** 追加 Run 事件：序号在 runs.last_event_seq 上原子递增，(run_id, seq) 严格递增无空洞。 */
export async function appendRunEvent(
  tx: Db,
  runId: string,
  type: RunEventType,
  payload: RunEventPayload = {},
): Promise<number> {
  const safe = runEventPayloadSchema.parse(payload);
  const rows = await tx.$queryRaw<{ seq: number }[]>`
    UPDATE runs SET last_event_seq = last_event_seq + 1
    WHERE id = ${runId}::uuid
    RETURNING last_event_seq AS seq`;
  const seq = rows[0]?.seq;
  if (seq === undefined) throw new Error('Run 不存在');
  await tx.runEvent.create({
    data: { runId, seq, type, payload: safe as Prisma.InputJsonValue },
  });
  return seq;
}

/** 写 Outbox：dedupKey 唯一，同一业务动作只写一条（重复调用不生效）。 */
export async function enqueueOutbox(
  tx: Db,
  topic: OutboxTopic,
  payload: Record<string, unknown>,
  dedupKey: string,
  delayMs = 0,
): Promise<boolean> {
  const { count } = await tx.outboxEvent.createMany({
    data: [
      {
        topic,
        payload: payload as Prisma.InputJsonValue,
        dedupKey,
        delayMs: Math.max(0, Math.round(delayMs)),
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

/**
 * 20 远程取消（REQ-005、D-08）：Run 已请求取消时，为其中已受理（有 externalTaskId）、版本注册了取消地址的调用
 * 写入取消任务。业务键按调用唯一，重复调用（用户取消、取消期间刚受理）只投递一次。返回新写入的条数。
 */
export async function requestRemoteCancel(tx: Db, runId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM agent_invocations i
    JOIN node_runs n ON n.id = i.node_run_id
    JOIN agent_endpoints e ON e.agent_version_id = i.agent_version_id
    WHERE n.run_id = ${runId}::uuid AND i.status = 'ACCEPTED'
      AND i.external_task_id IS NOT NULL AND e.cancel_url_template IS NOT NULL`;
  let n = 0;
  for (const r of rows)
    if (
      await enqueueOutbox(
        tx,
        'agent-cancel',
        { kind: 'cancel', invocationId: r.id, attemptNo: 1 },
        `cancel:${r.id}:1`,
      )
    )
      n += 1;
  return n;
}

// ───────────── Run 终态处理（Worker 与 API 共用） ─────────────

const now = () => new Date();

interface Failure {
  errorCode: string;
  message: string;
}

/**
 * 21：节点停止（取消、失败、跳过）时作废其待确认的切换请求，各记一条 `node.switch_resolved`。
 * 以 status = PENDING 为条件更新，与确认/拒绝/过期并发时只有一方生效。
 */
export async function cancelPendingSwitches(
  tx: Db,
  runId: string,
  nodes: { id: string; nodeKey: string }[],
): Promise<void> {
  if (nodes.length === 0) return;
  const pending = await tx.switchRequest.findMany({
    where: { nodeRunId: { in: nodes.map((n) => n.id) }, status: 'PENDING' },
    select: { id: true, nodeRunId: true },
  });
  for (const p of pending) {
    const { count } = await tx.switchRequest.updateMany({
      where: { id: p.id, status: 'PENDING' },
      data: { status: 'CANCELLED', resolvedAt: now() },
    });
    if (count === 1)
      await appendRunEvent(tx, runId, 'node.switch_resolved', {
        nodeId: nodes.find((n) => n.id === p.nodeRunId)?.nodeKey,
        switchRequestId: p.id,
        status: 'CANCELLED',
      });
  }
}

/** 未终态的节点一并转为 `to`（取消、失败时）。 */
async function closeOpenNodes(tx: Tx, runId: string, to: 'FAILED' | 'CANCELLED', f?: Failure) {
  const open = await tx.nodeRun.findMany({
    where: { runId, status: { in: OPEN_NODE } },
    select: { id: true, nodeKey: true },
  });
  await cancelPendingSwitches(tx, runId, open);
  for (const n of open) {
    const ok = await transition(tx, 'nodeRun', n.id, to, {
      finishedAt: now(),
      ...(f ? { errorCode: f.errorCode, errorMessage: f.message } : {}),
    });
    if (ok)
      await appendRunEvent(tx, runId, to === 'FAILED' ? 'node.failed' : 'node.cancelled', {
        nodeId: n.nodeKey,
        ...(f ? { errorCode: f.errorCode, message: f.message } : {}),
      });
  }
  // 14：节点结束时作废尚未入库的产物（任何取消、失败路径都覆盖，包括恢复器；CR 第 2 轮 S-01）
  if (open.length)
    await tx.artifact.updateMany({
      where: { nodeRunId: { in: open.map((n) => n.id) }, scanStatus: 'PENDING' },
      data: {
        scanStatus: 'REJECTED',
        rejectCode: 'NODE_CLOSED',
        rejectMessage: '节点已结束或已取消，产物未入库',
        leaseUntil: null,
      },
    });
}

/** 释放冻结并记事件：失败（平台或服务方原因）与取消都不收费（FR-14：未交付不收费）。 */
async function releaseHold(tx: Tx, run: LockedRun, reason: string) {
  const h = await release(tx, run.holdId, { consumed: 0, reason });
  await appendRunEvent(tx, run.id, 'credit.updated', { status: h.status, credits: h.amount });
}

/**
 * 部分交付（16 REQ-002）：模板 Run 失败或取消、但有已交付（SUCCEEDED，产物已入库）的节点时，
 * 任务进入待验收、冻结保留，由用户对已交付部分验收（按已交付项结算）或拒绝；没有已交付节点返回 false。
 */
async function enterPartialReview(tx: Tx, run: LockedRun): Promise<boolean> {
  if (!run.workflowVersionId) return false;
  const delivered = await tx.nodeRun.count({ where: { runId: run.id, status: 'SUCCEEDED' } });
  if (delivered === 0) return false;
  const ok = await transition(tx, 'job', run.jobId, 'REVIEWING', {
    reviewingAt: now(),
    reviewRemindedAt: null,
    partialDelivery: true,
  });
  if (ok)
    await appendRunEvent(tx, run.id, 'job.reviewing', { status: 'REVIEWING', count: delivered });
  return ok;
}

/**
 * Run 失败：节点失败、任务失败、冻结全部释放。调用方已持有 Run 行锁。
 * 16：模板 Run 有已交付节点时任务改为待验收（部分交付），冻结保留到验收。
 */
export async function failRun(tx: Tx, run: LockedRun, f: Failure): Promise<boolean> {
  const ok = await transition(tx, 'run', run.id, 'FAILED', {
    finishedAt: now(),
    errorCode: f.errorCode,
    errorMessage: f.message,
  });
  if (!ok) return false;
  await closeOpenNodes(tx, run.id, 'FAILED', f);
  // 21：批量转 FAILED 的调用同样记入熔断结果（多为平台原因、不计入；占着探测资格的据此释放，CR21 S-05）
  const failing = await tx.agentInvocation.findMany({
    where: { nodeRun: { runId: run.id }, status: { in: ['PREPARED', 'RETRY_WAIT'] } },
    select: { id: true, agentId: true },
  });
  for (const i of failing)
    await recordCallOutcome(tx, {
      invocationId: i.id,
      agentId: i.agentId,
      status: 'FAILED',
      code: f.errorCode,
    });
  await tx.agentInvocation.updateMany({
    where: { id: { in: failing.map((i) => i.id) }, status: { in: ['PREPARED', 'RETRY_WAIT'] } },
    data: { status: 'FAILED', finishedAt: now(), errorCode: f.errorCode, errorMessage: f.message },
  });
  await appendRunEvent(tx, run.id, 'run.failed', { errorCode: f.errorCode, message: f.message });
  if (await enterPartialReview(tx, run)) return true;
  await transition(tx, 'job', run.jobId, 'FAILED');
  await releaseHold(tx, run, 'FAILED');
  return true;
}

/** 可以直接取消收尾的 Run 状态（UNKNOWN_OUTCOME → CANCELLED 只属于 18 的核对流程）。 */
const CANCELLABLE_RUN = ['QUEUED', 'RETRY_WAIT', 'CANCEL_REQUESTED'];

/**
 * Run 取消完成：节点、未发出或等待重试的调用取消，任务取消，冻结全部释放。
 * 调用方须持有 Run 行锁；这里在锁内重查（CR 第 3 轮 N-01），任何入口（API、Worker、恢复器、过时候选）都走同一保护：
 * - Run 不在 QUEUED / RETRY_WAIT / CANCEL_REQUESTED：不动，返回 null；
 * - 仍有在途调用（SENT / ACCEPTED）：不能收尾（等结果写回再收尾），返回 null；
 * - 有可能已执行的调用（等待重试且可能已执行、或已是 UNKNOWN）：不按“未交付”释放冻结（REQ-008 优先于 REQ-009），
 *   转为结果不明、冻结保持待核对，返回 'UNKNOWN_OUTCOME'（CR 第 2 轮 B-01）。
 */
export async function cancelRun(
  tx: Tx,
  run: LockedRun,
): Promise<'CANCELLED' | 'UNKNOWN_OUTCOME' | null> {
  const current = await tx.run.findUnique({ where: { id: run.id }, select: { status: true } });
  if (!current || !CANCELLABLE_RUN.includes(current.status)) return null;
  const open = await tx.agentInvocation.findMany({
    where: {
      nodeRun: { runId: run.id },
      OR: [
        { status: { in: ['SENT', 'ACCEPTED', 'UNKNOWN'] } },
        { status: 'RETRY_WAIT', mayHaveExecuted: true },
      ],
    },
    select: {
      id: true,
      status: true,
      attemptCount: true,
      nodeRun: { select: { nodeKey: true } },
    },
  });
  if (open.some((i) => i.status === 'SENT' || i.status === 'ACCEPTED')) return null;
  if (open.length > 0) {
    const message = '已取消，但此前的尝试可能已被服务方执行，结果待核对';
    for (const inv of open) {
      if (inv.status !== 'RETRY_WAIT') continue;
      const moved = await transition(
        tx,
        'invocation',
        inv.id,
        'UNKNOWN',
        { nextRetryAt: null, errorCode: 'CANCEL_OUTCOME_UNKNOWN', errorMessage: message },
        { status: 'RETRY_WAIT', attemptCount: inv.attemptCount },
      );
      if (moved)
        await appendRunEvent(tx, run.id, 'invocation.uncertain', {
          nodeId: inv.nodeRun!.nodeKey,
          errorCode: 'CANCEL_OUTCOME_UNKNOWN',
          message,
        });
    }
    const ok = await markUnknown(tx, run, { errorCode: 'CANCEL_OUTCOME_UNKNOWN', message });
    // 排队或等待重试时直接取消的 Run 没有经过 CANCEL_REQUESTED：补记取消时刻，核对时统一按取消来源识别
    if (ok)
      await tx.run.updateMany({
        where: { id: run.id, cancelRequestedAt: null },
        data: { cancelRequestedAt: now() },
      });
    return ok ? 'UNKNOWN_OUTCOME' : null;
  }
  return (await finishCancelled(tx, run, CANCELLABLE_RUN)) ? 'CANCELLED' : null;
}

/** 取消收尾（cancelRun 与 18 核对后按取消收尾共用）：Run 从 `from` 中的状态转为 CANCELLED。 */
async function finishCancelled(tx: Tx, run: LockedRun, from: string[]): Promise<boolean> {
  const ok = await transition(
    tx,
    'run',
    run.id,
    'CANCELLED',
    { finishedAt: now() },
    { status: { in: from } },
  );
  if (!ok) return false;
  await closeOpenNodes(tx, run.id, 'CANCELLED');
  await tx.agentInvocation.updateMany({
    where: { nodeRun: { runId: run.id }, status: { in: ['PREPARED', 'RETRY_WAIT'] } },
    data: { status: 'CANCELLED', finishedAt: now() },
  });
  await tx.taskAssignment.updateMany({
    where: { runId: run.id, status: { in: ['PROPOSED', 'ACCEPTED'] } },
    data: { status: 'CANCELLED' },
  });
  await appendRunEvent(tx, run.id, 'run.cancelled');
  // 16：模板 Run 取消前已有交付的节点 → 部分交付待验收（冻结保留）
  if (await enterPartialReview(tx, run)) return true;
  await transition(tx, 'job', run.jobId, 'CANCELLED');
  await releaseHold(tx, run, 'USER_CANCELLED');
  return true;
}

/** Run 成功：任务进入待验收，冻结保持到验收（PRD §4.4：Run 成功不代表已验收）。 */
export async function succeedRun(tx: Tx, run: LockedRun): Promise<boolean> {
  const ok = await transition(tx, 'run', run.id, 'SUCCEEDED', { finishedAt: now() });
  if (!ok) return false;
  await transition(tx, 'job', run.jobId, 'REVIEWING', {
    reviewingAt: now(),
    reviewRemindedAt: null,
    partialDelivery: false,
  });
  await appendRunEvent(tx, run.id, 'run.succeeded');
  return true;
}

/** 结果不明：冻结保持，等待人工核对（18），不自动切换服务、不重复收费。 */
export async function markUnknown(tx: Tx, run: LockedRun, f: Failure): Promise<boolean> {
  const ok = await transition(tx, 'run', run.id, 'UNKNOWN_OUTCOME', {
    errorCode: f.errorCode,
    errorMessage: f.message,
  });
  if (!ok) return false;
  // 模板任务：Run 不再推进（编排器与派发都跳过 UNKNOWN_OUTCOME），其他分支在同一事务内收口（R5-I01）
  if (run.workflowVersionId) await settleWorkflowBranches(tx, run.id);
  await appendRunEvent(tx, run.id, 'run.unknown_outcome', {
    errorCode: f.errorCode,
    message: f.message,
  });
  return true;
}

/** 因取消转入结果不明（13 cancelRun）的错误码：核对后按取消收尾 */
export const CANCEL_OUTCOME_UNKNOWN = 'CANCEL_OUTCOME_UNKNOWN';

/** 模板任务失败或超时停止时、有可能已执行的重试而转入结果不明的错误码（不是用户取消，核对后按失败/成功收尾） */
export const WORKFLOW_OUTCOME_UNKNOWN = 'WORKFLOW_OUTCOME_UNKNOWN';

/**
 * 结果不明的 Run 是否源自用户取消（核对后按取消收尾、成功结果不入库不计费，与 CANCEL_REQUESTED 一致）。
 * 唯一依据是取消请求时刻：取消中发生超时、网络错误或执行中断时 Run 的错误码是原始调用错误（18 CR S-01）；
 * 错误码不作依据——工作流失败停止也曾使用相同错误码，按错误码会把未取消的任务当作取消、漏计费（第 2 轮 R2-S01）。
 * 所有取消入口都会写 cancel_requested_at（API 取消中、cancelRun 直接转结果不明时补记）。
 */
export const isCancelOutcome = (run: Pick<LockedRun, 'status' | 'cancelRequestedAt'>) =>
  run.status === 'UNKNOWN_OUTCOME' && !!run.cancelRequestedAt;

async function statusOf(tx: Tx, runId: string) {
  return tx.run.findUnique({
    where: { id: runId },
    select: { status: true, errorCode: true, errorMessage: true, cancelRequestedAt: true },
  });
}

/**
 * 结果不明的 Run 收尾（18 DES-003）：核对（或迟到的进行中调用结果）使节点到达终态后调用，调用方持有 Run 行锁。
 * - Run 已不是 UNKNOWN_OUTCOME：不动，返回 null；
 * - 仍有未终态的节点（UNKNOWN / 在途调用、产物入库中）：保持，返回 'waiting'；
 * - 因取消转入结果不明：按取消收尾（模板任务有已交付节点进入部分交付待验收，否则释放冻结）；
 * - 必需节点全部成功：Run 成功、任务待验收；
 * - 否则按失败收尾（failRun：模板任务有已交付节点进入部分交付待验收，否则释放冻结）。
 */
export async function settleUnknownRun(
  tx: Tx,
  run: LockedRun,
): Promise<'waiting' | 'succeeded' | 'failed' | 'cancelled' | null> {
  const cur = await statusOf(tx, run.id);
  if (cur?.status !== 'UNKNOWN_OUTCOME') return null;
  const nodes = await tx.nodeRun.findMany({
    where: { runId: run.id },
    orderBy: { createdAt: 'asc' },
    select: { status: true, definition: true, errorCode: true, errorMessage: true },
  });
  if (nodes.some((n) => OPEN_NODE.includes(n.status))) return 'waiting';
  const locked = {
    ...run,
    status: cur.status,
    errorCode: cur.errorCode,
    cancelRequestedAt: cur.cancelRequestedAt,
  };
  if (isCancelOutcome(locked))
    return (await finishCancelled(tx, locked, ['UNKNOWN_OUTCOME'])) ? 'cancelled' : null;
  const required = (n: (typeof nodes)[number]) =>
    (n.definition as { required?: boolean } | null)?.required !== false;
  const unsuccessful = nodes.filter((n) => required(n) && n.status !== 'SUCCEEDED');
  if (nodes.length > 0 && unsuccessful.length === 0)
    return (await succeedRun(tx, locked)) ? 'succeeded' : null;
  const root = unsuccessful.find((n) => n.status === 'FAILED') ?? unsuccessful[0];
  const f = {
    errorCode: root?.errorCode ?? cur.errorCode ?? 'NODE_FAILED',
    message: root?.errorMessage ?? cur.errorMessage ?? '核对后判定未交付',
  };
  return (await failRun(tx, locked, f)) ? 'failed' : null;
}

/** 已发出或已返回结果的调用：继续等其结果写回、核对或产物入库，不在这里处理 */
const IN_FLIGHT_INVOCATION = ['SENT', 'ACCEPTED', 'UNKNOWN', 'SUCCEEDED'];

/**
 * 模板 Run 转为结果不明时收口其他分支（R5-I01），调用方持有 Run 行锁：
 * - 可能已执行的等待重试调用 → UNKNOWN，各记 `invocation.uncertain`（进入 18 的核对）；
 * - 进行中（SENT / ACCEPTED / 入库中）的调用不动，结果照常写回；
 * - 尚未发出或确定未执行的节点停止：失败节点的下游（必需依赖 FAILED 或依赖已 SKIPPED）标 SKIPPED，
 *   其余 CANCELLED（与 workflow-engine nextStep 的阻断传播一致）。
 */
async function settleWorkflowBranches(tx: Tx, runId: string): Promise<void> {
  const message = '工作流结果不明，此前的尝试可能已被服务方执行，结果待核对';
  const nodes = await tx.nodeRun.findMany({
    where: { runId },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      nodeKey: true,
      status: true,
      definition: true,
      invocation: { select: { id: true, status: true, attemptCount: true, mayHaveExecuted: true } },
    },
  });
  const state = new Map(nodes.map((n) => [n.nodeKey, n.status as string]));
  const defOf = (n: (typeof nodes)[number]) =>
    (n.definition ?? {}) as { deps?: string[]; required?: boolean };
  const required = new Map(nodes.map((n) => [n.nodeKey, defOf(n).required !== false]));
  for (const n of nodes) {
    // 21：等待确认切换的节点（原调用已失败、新服务未调用）直接停止，待确认请求随之作废
    if (!['READY', 'RUNNING', 'WAITING_CONFIRMATION'].includes(n.status)) continue;
    const inv = n.invocation;
    if (inv && IN_FLIGHT_INVOCATION.includes(inv.status)) continue;
    // 21：调用已确定失败、等待故障切换任务的节点：切换任务看到结果不明会按原失败收尾
    if (inv?.status === 'FAILED' && n.status !== 'WAITING_CONFIRMATION') continue;
    if (inv?.status === 'RETRY_WAIT' && inv.mayHaveExecuted) {
      const moved = await transition(
        tx,
        'invocation',
        inv.id,
        'UNKNOWN',
        { nextRetryAt: null, errorCode: 'CANCEL_OUTCOME_UNKNOWN', errorMessage: message },
        { status: 'RETRY_WAIT', attemptCount: inv.attemptCount },
      );
      if (moved)
        await appendRunEvent(tx, runId, 'invocation.uncertain', {
          nodeId: n.nodeKey,
          errorCode: 'CANCEL_OUTCOME_UNKNOWN',
          message,
        });
      continue;
    }
    if (await cancelNode(tx, runId, n, 'CANCELLED')) state.set(n.nodeKey, 'CANCELLED');
  }
  // 等待中的节点按依赖传播到不动点
  for (let changed = true; changed;) {
    changed = false;
    for (const n of nodes) {
      if (state.get(n.nodeKey) !== 'PENDING') continue;
      const deps = defOf(n).deps ?? [];
      const blocked = deps.some(
        (d) => state.get(d) === 'SKIPPED' || (required.get(d) && state.get(d) === 'FAILED'),
      );
      // 依赖仍在等待时先等它定下来，阻断原因才能沿链传播
      if (!blocked && deps.some((d) => state.get(d) === 'PENDING')) continue;
      const to = blocked ? 'SKIPPED' : 'CANCELLED';
      if (await cancelNode(tx, runId, n, to)) {
        state.set(n.nodeKey, to);
        changed = true;
      }
    }
  }
  // 防御：仍未定的等待节点（依赖数据异常）停止派发
  for (const n of nodes)
    if (state.get(n.nodeKey) === 'PENDING' && (await cancelNode(tx, runId, n, 'CANCELLED')))
      state.set(n.nodeKey, 'CANCELLED');
}

// ───────────── 15：节点终态交给编排器 ─────────────

/** 节点仍在处理中的状态（可转为终态）；21：等待确认切换服务的节点也未结束 */
const OPEN_NODE: NodeRunStatus[] = [
  'PENDING',
  'READY',
  'RUNNING',
  'WAITING_EXTERNAL',
  'WAITING_CONFIRMATION',
];

/** 投递一次工作流推进（workflow-control）。`reason` 区分去重：同一节点同一终态只投递一次。 */
export async function enqueueAdvance(tx: Db, runId: string, reason: string): Promise<boolean> {
  return enqueueOutbox(tx, 'workflow-control', { kind: 'advance', runId }, `wf:${runId}:${reason}`);
}

type WorkflowFlags = Pick<LockedRun, 'workflowVersionId' | 'errorCode' | 'deadlineAt'>;
export const isWorkflowRun = (run: Pick<LockedRun, 'workflowVersionId'>) => !!run.workflowVersionId;
/** 模板任务失败中：不再发起新的调用（含技术重试），等进行中的调用结束后由编排器收尾。 */
export const isWorkflowFailing = (run: WorkflowFlags, at = Date.now()) =>
  isWorkflowRun(run) && (!!run.errorCode || (!!run.deadlineAt && run.deadlineAt.getTime() <= at));

/**
 * 节点已成功（调用方已把节点转为 SUCCEEDED 并写事件）之后的 Run 推进（15 DES-004）：
 * - 单服务任务：节点即 Run，Run 成功、任务待验收（13 原逻辑）；
 * - 模板任务：编排器是唯一推进者，这里只投递推进，由它计算下一批 READY 或收尾。
 */
export async function afterNodeSucceeded(
  tx: Tx,
  run: LockedRun,
  nodeRunId: string,
): Promise<'succeeded' | 'advancing'> {
  // 18：结果不明的 Run（核对成功、或迟到的进行中结果）由收尾规则决定，编排器不推进 UNKNOWN_OUTCOME
  if ((await statusOf(tx, run.id))?.status === 'UNKNOWN_OUTCOME') {
    const r = await settleUnknownRun(tx, run);
    return r === 'succeeded' ? 'succeeded' : 'advancing';
  }
  if (!isWorkflowRun(run)) {
    await succeedRun(tx, run);
    return 'succeeded';
  }
  await enqueueAdvance(tx, run.id, `node:${nodeRunId}:succeeded`);
  return 'advancing';
}

/**
 * 节点失败（确定未交付）：
 * - 单服务任务：Run 失败、冻结全部释放（13 原逻辑）；
 * - 模板任务：只把该节点转为 FAILED（作废其未入库产物），由编排器决定阻断下游、停止派发与 Run 收尾。
 */
export async function failNode(
  tx: Tx,
  run: LockedRun,
  node: { id: string; nodeKey: string },
  f: Failure,
): Promise<'failed' | 'advancing'> {
  // 18：结果不明的 Run 只记节点失败，再按收尾规则决定（可能仍等待其他节点、或因取消转入而按取消收尾）
  const unknown = (await statusOf(tx, run.id))?.status === 'UNKNOWN_OUTCOME';
  if (!isWorkflowRun(run) && !unknown) {
    await failRun(tx, run, f);
    return 'failed';
  }
  const ok = await transition(tx, 'nodeRun', node.id, 'FAILED', {
    finishedAt: now(),
    errorCode: f.errorCode,
    errorMessage: f.message,
  });
  if (ok) {
    // 必需节点失败：与节点失败同事务写入失败中标记（CR I B-01）。之后的派发认领、重试与恢复重放
    // 在 Run 行锁内看到标记即停止，不必等编排器消费推进任务
    const def = await tx.nodeRun.findUnique({
      where: { id: node.id },
      select: { definition: true },
    });
    const required = (def?.definition as { required?: boolean } | null)?.required !== false;
    if (required && !run.errorCode) {
      const message = `节点 ${node.nodeKey} 失败：${f.message}`.slice(0, 500);
      await tx.run.update({
        where: { id: run.id },
        data: { errorCode: f.errorCode, errorMessage: message },
      });
      run.errorCode = f.errorCode;
    }
    await appendRunEvent(tx, run.id, 'node.failed', {
      nodeId: node.nodeKey,
      errorCode: f.errorCode,
      message: f.message,
    });
    await tx.artifact.updateMany({
      where: { nodeRunId: node.id, scanStatus: 'PENDING' },
      data: {
        scanStatus: 'REJECTED',
        rejectCode: 'NODE_CLOSED',
        rejectMessage: '节点已失败，产物未入库',
        leaseUntil: null,
      },
    });
  }
  if (unknown) {
    const r = await settleUnknownRun(tx, run);
    return r === 'waiting' ? 'advancing' : 'failed';
  }
  await enqueueAdvance(tx, run.id, `node:${node.id}:failed`);
  return 'advancing';
}

/** 模板任务中尚未发出调用的节点停止派发：节点取消，未发出或等待重试（确定未执行）的调用一并取消。 */
export async function cancelNode(
  tx: Tx,
  runId: string,
  node: { id: string; nodeKey: string },
  to: 'CANCELLED' | 'SKIPPED',
): Promise<boolean> {
  const ok = await transition(tx, 'nodeRun', node.id, to, { finishedAt: now() });
  if (!ok) return false;
  await cancelPendingSwitches(tx, runId, [node]);
  await tx.agentInvocation.updateMany({
    where: {
      nodeRunId: node.id,
      OR: [{ status: 'PREPARED' }, { status: 'RETRY_WAIT', mayHaveExecuted: false }],
    },
    data: { status: 'CANCELLED', finishedAt: now(), nextRetryAt: null },
  });
  // 防御：停止的节点不应有入库中的产物（编排器不会停止产物处理中的节点，CR I-03），有则一并作废
  await tx.artifact.updateMany({
    where: { nodeRunId: node.id, scanStatus: 'PENDING' },
    data: {
      scanStatus: 'REJECTED',
      rejectCode: 'NODE_CLOSED',
      rejectMessage: '节点已停止，产物未入库',
      leaseUntil: null,
    },
  });
  await appendRunEvent(tx, runId, to === 'SKIPPED' ? 'node.skipped' : 'node.cancelled', {
    nodeId: node.nodeKey,
  });
  return true;
}

export { OPEN_NODE };
