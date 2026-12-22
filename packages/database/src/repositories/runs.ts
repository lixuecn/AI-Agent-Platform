import {
  type OutboxTopic,
  type RunEventPayload,
  runEventPayloadSchema,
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
  return count === 1;
}

export interface LockedRun {
  id: string;
  jobId: string;
  holdId: string;
  status: string;
  ownerId: string;
}

/** 锁住 Run 行（FOR UPDATE）并返回当前状态；不存在返回 null。 */
export async function lockRun(tx: Tx, runId: string): Promise<LockedRun | null> {
  const rows = await tx.$queryRaw<LockedRun[]>`
    SELECT r.id, r.job_id AS "jobId", r.hold_id AS "holdId", r.status::text AS status,
           j.owner_id AS "ownerId"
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

// ───────────── Run 终态处理（Worker 与 API 共用） ─────────────

const now = () => new Date();

interface Failure {
  errorCode: string;
  message: string;
}

/** 未终态的节点一并转为 `to`（取消、失败时）。 */
async function closeOpenNodes(tx: Tx, runId: string, to: 'FAILED' | 'CANCELLED', f?: Failure) {
  const open = await tx.nodeRun.findMany({
    where: { runId, status: { in: ['PENDING', 'READY', 'RUNNING', 'WAITING_EXTERNAL'] } },
    select: { id: true, nodeKey: true },
  });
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

/** Run 失败：节点失败、任务失败、冻结全部释放。调用方已持有 Run 行锁。 */
export async function failRun(tx: Tx, run: LockedRun, f: Failure): Promise<boolean> {
  const ok = await transition(tx, 'run', run.id, 'FAILED', {
    finishedAt: now(),
    errorCode: f.errorCode,
    errorMessage: f.message,
  });
  if (!ok) return false;
  await closeOpenNodes(tx, run.id, 'FAILED', f);
  await tx.agentInvocation.updateMany({
    where: { nodeRun: { runId: run.id }, status: { in: ['PREPARED', 'RETRY_WAIT'] } },
    data: { status: 'FAILED', finishedAt: now(), errorCode: f.errorCode, errorMessage: f.message },
  });
  await transition(tx, 'job', run.jobId, 'FAILED');
  await appendRunEvent(tx, run.id, 'run.failed', { errorCode: f.errorCode, message: f.message });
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
          nodeId: inv.nodeRun.nodeKey,
          errorCode: 'CANCEL_OUTCOME_UNKNOWN',
          message,
        });
    }
    const ok = await markUnknown(tx, run, { errorCode: 'CANCEL_OUTCOME_UNKNOWN', message });
    return ok ? 'UNKNOWN_OUTCOME' : null;
  }
  const ok = await transition(
    tx,
    'run',
    run.id,
    'CANCELLED',
    { finishedAt: now() },
    { status: { in: CANCELLABLE_RUN } },
  );
  if (!ok) return null;
  await closeOpenNodes(tx, run.id, 'CANCELLED');
  await tx.agentInvocation.updateMany({
    where: { nodeRun: { runId: run.id }, status: { in: ['PREPARED', 'RETRY_WAIT'] } },
    data: { status: 'CANCELLED', finishedAt: now() },
  });
  await tx.taskAssignment.updateMany({
    where: { runId: run.id, status: { in: ['PROPOSED', 'ACCEPTED'] } },
    data: { status: 'CANCELLED' },
  });
  await transition(tx, 'job', run.jobId, 'CANCELLED');
  await appendRunEvent(tx, run.id, 'run.cancelled');
  await releaseHold(tx, run, 'USER_CANCELLED');
  return 'CANCELLED';
}

/** Run 成功：任务进入待验收，冻结保持到验收（PRD §4.4：Run 成功不代表已验收）。 */
export async function succeedRun(tx: Tx, run: LockedRun): Promise<boolean> {
  const ok = await transition(tx, 'run', run.id, 'SUCCEEDED', { finishedAt: now() });
  if (!ok) return false;
  await transition(tx, 'job', run.jobId, 'REVIEWING');
  await appendRunEvent(tx, run.id, 'run.succeeded');
  return true;
}

/** 结果不明：冻结保持，等待人工核对（18），不自动切换服务、不重复收费。 */
export async function markUnknown(tx: Tx, run: LockedRun, f: Failure): Promise<boolean> {
  const ok = await transition(tx, 'run', run.id, 'UNKNOWN_OUTCOME', {
    errorCode: f.errorCode,
    errorMessage: f.message,
  });
  if (ok)
    await appendRunEvent(tx, run.id, 'run.unknown_outcome', {
      errorCode: f.errorCode,
      message: f.message,
    });
  return ok;
}
