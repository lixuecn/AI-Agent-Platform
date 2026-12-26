import { AcceptanceError } from '../errors';
import type { InvocationReconciliation } from '../generated/prisma/client';
import type { TransactionClient } from './db';
import { appendRunEvent, enqueueOutbox, failNode, lockRun, transition } from './runs';

/**
 * 18 DES-003 未知结果核对。
 * - 判定失败：同一事务内锁 Run、调用 UNKNOWN → FAILED（RECONCILED_FAILED）、节点失败并按收尾规则结束 Run；
 *   并发占用不提前释放（远端可能仍在执行），保留到安全过期后由恢复器释放（调用已不是 UNKNOWN）。
 * - 判定成功：记 PENDING 并投递 `invocation-reconcile`，Worker 用同一调用向服务方查询一次：
 *   查到成功按正常成功流程写回（以调用仍为 UNKNOWN 为条件）并记 APPLIED；否则记 REJECTED，调用保持 UNKNOWN。
 * 部分唯一索引保证同一调用最多一条 PENDING 或 APPLIED。
 */

type Tx = TransactionClient;

export const RECONCILED_FAILED = 'RECONCILED_FAILED';

export interface ReconcileRequest {
  invocationId: string;
  resolution: 'succeeded' | 'failed';
  evidence: string;
  reason: string;
  externalTaskId?: string | null;
  actorId: string;
}

export interface ReconcileResult {
  reconciliation: InvocationReconciliation;
  runId: string;
}

export async function requestReconcile(tx: Tx, input: ReconcileRequest): Promise<ReconcileResult> {
  const found = await tx.agentInvocation.findUnique({
    where: { id: input.invocationId },
    select: { nodeRun: { select: { runId: true } } },
  });
  if (!found) throw new AcceptanceError('NOT_FOUND', '调用不存在');
  // 21：被故障切换取代的历史调用（只可能是确定失败或已取消）不在核对范围
  if (!found.nodeRun) throw new AcceptanceError('INVALID_STATE', '调用不是结果不明状态');
  const runId = found.nodeRun.runId;
  const run = await lockRun(tx, runId);
  if (!run) throw new AcceptanceError('NOT_FOUND', '调用不存在');
  // 锁内重读：已有进行中或已生效的核对优先报冲突（重复提交），其次才是状态不符
  const active = await tx.invocationReconciliation.findFirst({
    where: { invocationId: input.invocationId, status: { in: ['PENDING', 'APPLIED'] } },
    select: { status: true },
  });
  if (active)
    throw new AcceptanceError(
      'CONFLICT',
      active.status === 'PENDING' ? '该调用已有进行中的核对' : '该调用已核对',
    );
  const inv = await tx.agentInvocation.findUniqueOrThrow({
    where: { id: input.invocationId },
    select: {
      id: true,
      status: true,
      externalTaskId: true,
      nodeRun: { select: { id: true, nodeKey: true } },
    },
  });
  if (inv.status !== 'UNKNOWN') throw new AcceptanceError('INVALID_STATE', '调用不是结果不明状态');
  if (run.status !== 'UNKNOWN_OUTCOME')
    throw new AcceptanceError('INVALID_STATE', '执行不是结果待核对状态');
  const externalTaskId = inv.externalTaskId ?? input.externalTaskId?.trim() ?? null;
  if (input.resolution === 'succeeded' && !externalTaskId)
    throw new AcceptanceError(
      'INVALID_STATE',
      '调用没有外部任务号，判定成功需要提供服务方的外部任务号以便查询结果',
    );

  const base = {
    invocationId: inv.id,
    runId,
    resolution: input.resolution,
    evidence: input.evidence,
    reason: input.reason,
    externalTaskId,
    actorId: input.actorId,
  };
  if (input.resolution === 'succeeded') {
    const rec = await tx.invocationReconciliation.create({ data: { ...base, status: 'PENDING' } });
    await enqueueOutbox(
      tx,
      'invocation-reconcile',
      { kind: 'reconcile', reconciliationId: rec.id },
      `reconcile:${rec.id}`,
    );
    return { reconciliation: rec, runId };
  }

  const message = '人工核对判定服务方未交付';
  const moved = await transition(
    tx,
    'invocation',
    inv.id,
    'FAILED',
    {
      finishedAt: new Date(),
      nextPollAt: null,
      errorClass: 'FAILED_PERMANENT',
      errorCode: RECONCILED_FAILED,
      errorMessage: message,
    },
    { status: 'UNKNOWN' },
  );
  if (!moved) throw new AcceptanceError('INVALID_STATE', '调用不是结果不明状态');
  const rec = await tx.invocationReconciliation.create({
    data: { ...base, status: 'APPLIED', finishedAt: new Date() },
  });
  await appendRunEvent(tx, runId, 'invocation.reconciled', {
    nodeId: inv.nodeRun!.nodeKey,
    status: 'FAILED',
    message,
  });
  await failNode(
    tx,
    run,
    { id: inv.nodeRun!.id, nodeKey: inv.nodeRun!.nodeKey },
    {
      errorCode: RECONCILED_FAILED,
      message,
    },
  );
  return { reconciliation: rec, runId };
}

/** 判定成功的核对写入结论（Worker 调用，调用方已持有 Run 行锁）：只从 PENDING 推进一次。 */
/** 认领时长：覆盖一次状态查询（30 秒）与结果准备；Worker 中断时到期后可被重新认领 */
export const RECONCILE_CLAIM_MS = 120_000;

/**
 * 认领一次核对查询（CR I-01）：PENDING 且未被认领或认领已过期时写入新令牌，返回令牌；否则 null。
 * 同一核对同时只有一个 Worker 向服务方查询，写回（finishReconcile）以令牌为条件，过期认领者的结论不会覆盖。
 */
export async function claimReconcile(
  db: Pick<Tx, '$executeRaw'>,
  id: string,
  token: string,
): Promise<boolean> {
  // 到期判断统一用数据库时钟（与 lockClaim 一致，不受应用主机时钟偏差影响）
  const n = await db.$executeRaw`
    UPDATE invocation_reconciliations
    SET claim_token = ${token}::uuid,
        claimed_until = clock_timestamp() + ${RECONCILE_CLAIM_MS} * interval '1 millisecond'
    WHERE id = ${id}::uuid AND status = 'PENDING' AND resolution = 'succeeded'
      AND (claimed_until IS NULL OR claimed_until <= clock_timestamp())`;
  return n === 1;
}

/**
 * 锁住核对行并复核本次认领仍有效：PENDING、令牌一致、认领未过期（第 2 轮 R2-S02）。
 * 调用方须已持有 Run 行锁（锁顺序 Run → 核对）；行锁持有到事务结束，
 * 期间其他 Worker 的重新认领（claimReconcile 的条件更新）会等待本事务提交，提交后读到非 PENDING 而失败。
 */
export async function lockClaim(tx: Tx, id: string, token: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT (status = 'PENDING' AND claim_token = ${token}::uuid AND claimed_until > clock_timestamp()) AS ok
    FROM invocation_reconciliations WHERE id = ${id}::uuid
    FOR UPDATE`;
  return rows[0]?.ok === true;
}

/** 认领已失效：写回中途发现时抛出，使整个事务（含已推进的调用、节点、Run）回滚 */
export class ClaimLostError extends Error {
  constructor() {
    super('核对认领已失效');
    this.name = 'ClaimLostError';
  }
}

/**
 * 判定失败后服务方可能仍在执行（CR S-03）：调用 FAILED 且错误码为 RECONCILED_FAILED。
 * 恢复器与 UNKNOWN 一样把并发占用保留到安全过期。
 */
export const mayStillExecute = (inv: { status: string; errorCode: string | null }) =>
  inv.status === 'UNKNOWN' || (inv.status === 'FAILED' && inv.errorCode === RECONCILED_FAILED);

export async function finishReconcile(
  tx: Tx,
  id: string,
  outcome: { status: 'APPLIED' } | { status: 'REJECTED'; rejectReason: string },
  claimToken?: string,
): Promise<boolean> {
  const { count } = await tx.invocationReconciliation.updateMany({
    where: { id, status: 'PENDING', ...(claimToken ? { claimToken } : {}) },
    data: {
      status: outcome.status,
      rejectReason: outcome.status === 'REJECTED' ? outcome.rejectReason.slice(0, 500) : null,
      finishedAt: new Date(),
    },
  });
  if (count === 1) {
    const rec = await tx.invocationReconciliation.findUniqueOrThrow({
      where: { id },
      select: { runId: true, invocation: { select: { nodeRun: { select: { nodeKey: true } } } } },
    });
    await appendRunEvent(tx, rec.runId, 'invocation.reconciled', {
      nodeId: rec.invocation.nodeRun!.nodeKey,
      status: outcome.status === 'APPLIED' ? 'SUCCEEDED' : 'REJECTED',
      message:
        outcome.status === 'APPLIED'
          ? '人工核对：已向服务方查到成功结果'
          : `人工核对未生效：${outcome.rejectReason}`.slice(0, 500),
    });
  }
  return count === 1;
}
