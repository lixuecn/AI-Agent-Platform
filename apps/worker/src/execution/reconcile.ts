import { randomUUID } from 'node:crypto';
import type { StatusOutcome } from '@agent-studio/agent-gateway';
import { reconciliations, runs } from '@agent-studio/database';
import type { ExecDeps } from './deps.js';
import { alertCredential, targetOf } from './deps.js';
import { completeSuccess, prepareOutput } from './finalize.js';

const QUERY_TIMEOUT_MS = 30_000;

export type ReconcileResult = 'skipped' | 'applied' | 'rejected';

/** 服务方查询结果不是成功时的拒绝原因（管理员可见；不含外部原始响应） */
function rejectReasonOf(outcome: Exclude<StatusOutcome, { kind: 'succeeded' }>): string {
  if (outcome.kind === 'running') return '服务方报告任务仍在执行，暂不能判定成功';
  if (outcome.code === 'AGENT_TASK_FAILED') return '服务方报告任务失败';
  if (outcome.code === 'AGENT_TASK_CANCELLED') return '服务方报告任务已取消';
  return `未能查到成功结果（${outcome.code}：${outcome.message}）`;
}

/**
 * 18 DES-003：判定成功的核对。用同一调用（invocationId + 外部任务号）向服务方查询一次：
 * - 查到成功：按正常成功流程写回（调用以 UNKNOWN 为条件转为 SUCCEEDED，产物入库或节点推进，Run 按收尾规则），记 APPLIED；
 * - 其他（不支持查询、查无此任务、仍在执行、服务方报告失败、查询出错）：记 REJECTED 与原因，调用保持 UNKNOWN。
 * 查询前先认领（令牌 + 到期时间），写回以 PENDING、本次令牌与调用 UNKNOWN 为条件；Worker 中断时认领到期后由恢复器补投重新认领。
 */
export async function applyReconcile(
  deps: ExecDeps,
  reconciliationId: string,
): Promise<ReconcileResult> {
  const { db } = deps;
  // 先认领（CR I-01）：同一核对的重复投递（恢复器补投与原任务并发）只有一个向服务方查询
  const token = randomUUID();
  if (!(await reconciliations.claimReconcile(db, reconciliationId, token))) return 'skipped';
  const rec = await db.invocationReconciliation.findUniqueOrThrow({
    where: { id: reconciliationId },
  });
  const inv = await db.agentInvocation.findUniqueOrThrow({
    where: { id: rec.invocationId },
    include: {
      nodeRun: {
        include: {
          assignment: {
            include: {
              subtask: true,
              agentVersion: { include: { endpoint: true, capabilities: true } },
            },
          },
        },
      },
    },
  });
  // 21：只有终态调用会被故障切换取代（脱离节点，数据库约束保证），这里的调用一定挂在节点上
  const node = inv.nodeRun!;
  const reject = (rejectReason: string) =>
    db.$transaction(async (tx) => {
      const run = await runs.lockRun(tx, node.runId);
      if (!run) return 'skipped' as const;
      if (!(await reconciliations.lockClaim(tx, rec.id, token))) return 'skipped' as const;
      return (await reconciliations.finishReconcile(
        tx,
        rec.id,
        { status: 'REJECTED', rejectReason },
        token,
      ))
        ? ('rejected' as const)
        : ('skipped' as const);
    });
  if (inv.status !== 'UNKNOWN') return reject('调用已不是结果不明状态');
  const externalTaskId = inv.externalTaskId ?? rec.externalTaskId;
  if (!externalTaskId) return reject('缺少外部任务号，无法向服务方查询');

  const target = targetOf(node.assignment.agentVersion, node.assignment.subtask.capabilityId);
  let outcome: StatusOutcome;
  try {
    outcome = await deps.gateway.queryStatus({
      target,
      invocationId: inv.id,
      externalTaskId,
      requestId: randomUUID(),
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
  } catch (e) {
    deps.logger.warn({ err: (e as Error).message, reconciliationId }, 'reconcile query threw');
    outcome = {
      kind: 'failed',
      class: 'RETRYABLE',
      code: 'AGENT_NETWORK_ERROR',
      message: '状态查询失败',
      mayHaveExecuted: true,
      autoRetry: true,
    };
  }
  alertCredential(deps.logger, outcome, {
    agentId: target.agentId,
    agentVersionId: inv.agentVersionId,
    invocationId: inv.id,
    phase: 'status',
  });
  if (outcome.kind !== 'succeeded') return reject(rejectReasonOf(outcome));

  const out = await prepareOutput(deps, outcome);
  const ref = { id: inv.id, nodeRunId: node.id, nodeKey: node.nodeKey, leaseFence: inv.leaseFence };
  try {
    return await db.$transaction(
      async (tx) => {
        const run = await runs.lockRun(tx, node.runId);
        if (!run) return 'skipped' as const;
        // 锁 Run → 锁核对行并复核认领（R2-S02）：认领过期、被他人重新认领或核对已结束，本次结论作废
        if (!(await reconciliations.lockClaim(tx, rec.id, token))) return 'skipped' as const;
        const r = await completeSuccess(tx, run, ref, out, { status: 'UNKNOWN' });
        const outcome =
          r === 'late'
            ? ({ status: 'REJECTED', rejectReason: '调用已不是结果不明状态' } as const)
            : ({ status: 'APPLIED' } as const);
        // 核对记录与业务推进必须一起提交：条件更新失败时回滚整个事务（不留下“业务已成功、核对未生效”）
        if (!(await reconciliations.finishReconcile(tx, rec.id, outcome, token)))
          throw new reconciliations.ClaimLostError();
        return r === 'late' ? ('rejected' as const) : ('applied' as const);
      },
      { maxWait: 5_000, timeout: 20_000 },
    );
  } catch (e) {
    if (e instanceof reconciliations.ClaimLostError) return 'skipped';
    throw e;
  }
}
