import { randomUUID } from 'node:crypto';
import type { CancelOutcome } from '@agent-studio/agent-gateway';
import { runs } from '@agent-studio/database';
import type { ExecDeps } from './deps.js';
import { alertCredential, targetOf } from './deps.js';
import { type PollResult, pollInvocation } from './status.js';

/** 远程取消最多尝试次数，以及暂时失败后的重试间隔（第 2、3 次） */
export const REMOTE_CANCEL_MAX_ATTEMPTS = 3;
export const REMOTE_CANCEL_RETRY_MS = [5_000, 15_000] as const;
const CANCEL_TIMEOUT_MS = 30_000;
const CLAIM_RETRIES = 3;

export type CancelResult =
  | { result: 'skipped' }
  | { result: 'requested' | 'retry' | 'failed'; runId: string; poll?: PollResult };

/**
 * 远程取消（20 REQ-005、D-08）：Run 已请求取消、调用仍在等待外部结果时，调用服务方注册的取消接口。
 * 取消只是请求：发送成功后立即查询一次状态（复用序号认领），服务方确认 CANCELLED 后由 13 的取消收尾把 Run 转为 CANCELLED；
 * 尚未确认的继续按原退避轮询。暂时失败最多重试 3 次；最终失败只记录事件，仍以轮询与核对为准。
 * 每次发送前以 cancel_attempt 条件递增认领尝试序号，总发送次数不超过 3 次。
 */
export async function cancelRemote(
  deps: ExecDeps,
  invocationId: string,
  attemptNo: number,
): Promise<CancelResult> {
  const { db } = deps;
  const inv = await db.agentInvocation.findUnique({
    where: { id: invocationId },
    include: {
      nodeRun: {
        include: {
          run: { select: { status: true } },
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
  if (!inv || inv.status !== 'ACCEPTED' || !inv.externalTaskId || !inv.nodeRun)
    return { result: 'skipped' };
  const node = inv.nodeRun;
  if (node.run.status !== 'CANCEL_REQUESTED') return { result: 'skipped' };
  const target = targetOf(node.assignment.agentVersion, node.assignment.subtask.capabilityId);
  if (!target.cancelUrlTemplate) return { result: 'skipped' };
  // 认领本次尝试（N-1 → N）：原任务与恢复补投的同序号任务只有一个能发送；已耗尽或已成功后迟到的任务跳过（CR 第 2 轮）
  if (attemptNo < 1 || attemptNo > REMOTE_CANCEL_MAX_ATTEMPTS) return { result: 'skipped' };
  const claimed = await db.agentInvocation.updateMany({
    where: { id: invocationId, status: 'ACCEPTED', cancelAttempt: attemptNo - 1 },
    data: { cancelAttempt: attemptNo, cancelAttemptedAt: new Date() },
  });
  if (claimed.count === 0) return { result: 'skipped' };

  const requestId = randomUUID();
  let outcome: CancelOutcome;
  try {
    outcome = await deps.gateway.cancel({
      target,
      invocationId,
      externalTaskId: inv.externalTaskId,
      requestId,
      signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    });
  } catch (e) {
    deps.logger.warn({ err: (e as Error).message, invocationId }, 'remote cancel threw');
    outcome = {
      kind: 'failed',
      class: 'RETRYABLE',
      code: 'AGENT_NETWORK_ERROR',
      message: '取消请求发送失败',
      mayHaveExecuted: true,
      autoRetry: true,
    };
  }
  alertCredential(deps.logger, outcome, {
    agentId: target.agentId,
    agentVersionId: inv.agentVersionId,
    invocationId,
    phase: 'status',
  });
  deps.logger.info(
    { requestId, runId: node.runId, invocationId, attemptNo, outcome: outcome.kind },
    'remote cancel sent',
  );

  if (outcome.kind === 'failed') {
    const retry =
      (outcome.class === 'RETRYABLE' || outcome.class === 'UNKNOWN') &&
      attemptNo < REMOTE_CANCEL_MAX_ATTEMPTS;
    const f = outcome;
    await db.$transaction(async (tx) => {
      const r = await runs.lockRun(tx, node.runId);
      if (!r) return;
      if (retry)
        await runs.enqueueOutbox(
          tx,
          'agent-cancel',
          { kind: 'cancel', invocationId, attemptNo: attemptNo + 1 },
          `cancel:${invocationId}:${attemptNo + 1}`,
          REMOTE_CANCEL_RETRY_MS[attemptNo - 1] ?? REMOTE_CANCEL_RETRY_MS.at(-1),
        );
      else
        await runs.appendRunEvent(tx, node.runId, 'invocation.cancel_sent', {
          nodeId: node.nodeKey,
          attemptNo,
          errorCode: f.code,
          message: '取消请求未被服务方接收，平台继续查询外部结果后收尾',
        });
    });
    return { result: retry ? 'retry' : 'failed', runId: node.runId };
  }

  await db.$transaction(async (tx) => {
    const r = await runs.lockRun(tx, node.runId);
    if (!r) return;
    await runs.appendRunEvent(tx, node.runId, 'invocation.cancel_sent', {
      nodeId: node.nodeKey,
      attemptNo,
      message: '已向服务方发出取消请求，等待服务方确认',
    });
  });
  // 立即查询确认；序号被其他查询抢先时按最新序号重试
  for (let i = 0; i < CLAIM_RETRIES; i++) {
    const cur = await db.agentInvocation.findUniqueOrThrow({
      where: { id: invocationId },
      select: { status: true, pollCount: true },
    });
    if (cur.status !== 'ACCEPTED') break;
    const poll = await pollInvocation(deps, invocationId, cur.pollCount + 1);
    if (poll !== 'skipped') return { result: 'requested', runId: node.runId, poll };
  }
  return { result: 'requested', runId: node.runId };
}
