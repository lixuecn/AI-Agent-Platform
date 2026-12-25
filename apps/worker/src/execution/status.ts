import { randomUUID } from 'node:crypto';
import type { StatusOutcome } from '@agent-studio/agent-gateway';
import { pollDelayMs } from '@agent-studio/contracts';
import { runs } from '@agent-studio/database';
import type { ExecDeps } from './deps.js';
import { alertCredential, targetOf } from './deps.js';
import { completeFailure, completeSuccess, markUncertain, prepareOutput } from './finalize.js';

/** 单次状态查询的超时；认领时把 nextPollAt 推到超时之后，恢复器不会把在途查询误判为丢失（CR） */
const QUERY_TIMEOUT_MS = 30_000;
const CLAIM_GRACE_MS = 15_000;

export type PollResult =
  'skipped' | 'running' | 'succeeded' | 'processing' | 'failed' | 'unknown' | 'late' | 'cancelled';

/**
 * agent-status（13 DES-006）：按注册的状态地址查询异步任务。
 * 每次查询先认领序号（poll_count 条件递增），重复或过期的投递认领不到；查询失败不等于任务失败，按退避继续；
 * 超过执行期限 → 结果不明（UNKNOWN_OUTCOME）。不用长时间睡眠占用 Worker：下一次查询以延迟任务投递。
 * 已请求取消的 Run 继续核对到外部终态后以取消收尾。
 */
export async function pollInvocation(
  deps: ExecDeps,
  invocationId: string,
  pollNo: number,
): Promise<PollResult> {
  const { db } = deps;
  const inv = await db.agentInvocation.findUnique({
    where: { id: invocationId },
    include: {
      nodeRun: {
        include: {
          run: { select: { jobId: true } },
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
  if (!inv || inv.status !== 'ACCEPTED' || !inv.externalTaskId) return 'skipped';
  const claimed = await db.agentInvocation.updateMany({
    where: { id: invocationId, status: 'ACCEPTED', pollCount: pollNo - 1 },
    data: {
      pollCount: pollNo,
      nextPollAt: new Date(Date.now() + QUERY_TIMEOUT_MS + CLAIM_GRACE_MS),
    },
  });
  if (claimed.count === 0) return 'skipped';

  const node = inv.nodeRun;
  const ref = { id: inv.id, nodeRunId: node.id, nodeKey: node.nodeKey, leaseFence: inv.leaseFence };
  // 写回只从本次认领的状态推进：期间被恢复器判为结果不明、或被更新的查询取代，都只记为迟到观测
  const own = { status: 'ACCEPTED', pollCount: pollNo };
  const finish = <T>(
    fn: (tx: Parameters<typeof completeFailure>[0], r: runs.LockedRun) => Promise<T>,
  ) =>
    db.$transaction(async (tx) => {
      const r = await runs.lockRun(tx, node.runId);
      if (!r) return 'skipped' as const;
      return fn(tx, r);
    });

  // 只按执行期限停止（长任务支持：不再限制查询次数，间隔由 pollDelayMs 退避到 60 秒）
  if (inv.deadline.getTime() <= Date.now()) {
    await finish((tx, r) =>
      markUncertain(
        tx,
        r,
        ref,
        { class: 'UNKNOWN', code: 'AGENT_TIMEOUT', message: '超过执行期限仍未完成，结果待核对' },
        own,
      ),
    );
    return 'unknown';
  }

  const target = targetOf(node.assignment.agentVersion, node.assignment.subtask.capabilityId);
  const requestId = randomUUID();
  deps.logger.info(
    {
      requestId,
      jobId: node.run.jobId,
      runId: node.runId,
      nodeId: node.nodeKey,
      invocationId,
      pollNo,
    },
    'invocation polling',
  );
  let outcome: StatusOutcome;
  try {
    outcome = await deps.gateway.queryStatus({
      target,
      invocationId: inv.id,
      externalTaskId: inv.externalTaskId,
      requestId,
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
  } catch (e) {
    deps.logger.warn({ err: (e as Error).message, invocationId }, 'status query threw');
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
  if (outcome.kind === 'succeeded') {
    const out = await prepareOutput(deps, outcome);
    const r = await finish((tx, run) => completeSuccess(tx, run, ref, out, own));
    return r;
  }
  // 服务方报告任务失败或取消：确定未交付
  if (
    outcome.kind === 'failed' &&
    (outcome.code === 'AGENT_TASK_FAILED' || outcome.code === 'AGENT_TASK_CANCELLED')
  ) {
    await finish((tx, r) => completeFailure(tx, r, ref, outcome as never, own));
    return 'failed';
  }
  // 地址失效、凭据失效等永久错误：无法继续核对 → 结果不明（对方可能仍在执行）
  if (outcome.kind === 'failed' && outcome.class === 'FAILED_PERMANENT') {
    await finish((tx, r) => markUncertain(tx, r, ref, outcome as never, own));
    return 'unknown';
  }

  // 仍在执行，或查询暂时失败：按退避排下一次查询
  const delay = pollDelayMs(inv.pollAfterMs ?? 2_000, pollNo);
  await db.$transaction(async (tx) => {
    const ok = await tx.agentInvocation.updateMany({
      where: { id: invocationId, status: 'ACCEPTED', pollCount: pollNo },
      data: { nextPollAt: new Date(Date.now() + delay) },
    });
    if (ok.count === 0) return;
    if (pollNo === 1 && outcome.kind === 'running')
      await runs.appendRunEvent(tx, node.runId, 'invocation.waiting', {
        nodeId: node.nodeKey,
        pollCount: pollNo,
      });
    await runs.enqueueOutbox(
      tx,
      'agent-status',
      { kind: 'status', invocationId, pollNo: pollNo + 1 },
      `status:${invocationId}:${pollNo + 1}`,
      delay,
    );
  });
  return 'running';
}
