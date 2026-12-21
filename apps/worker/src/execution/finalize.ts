import type { InvocationFailure, InvocationSucceeded } from '@agent-studio/agent-gateway';
import { JOB_LIMITS } from '@agent-studio/contracts';
import { generateKey } from '@agent-studio/agent-runtime';
import { type Prisma, runs, type TransactionClient } from '@agent-studio/database';
import { LeaseError, releaseLease, releaseReconciledLease } from '@agent-studio/service-governance';
import type { ExecDeps } from './deps.js';

type Tx = TransactionClient;

/**
 * 释放并发占用：有效租约直接释放；已过期转为待核对的，在写入终态的同一事务内按核对释放。
 * 两者都不匹配（已被释放或被新持有者取代）时忽略。
 */
export async function releaseAnyLease(tx: Tx, invocationId: string, token: bigint | null) {
  if (token === null) return;
  for (const release of [releaseLease, releaseReconciledLease]) {
    try {
      await release(tx, invocationId, token);
      return;
    } catch (e) {
      if (!(e instanceof LeaseError)) throw e;
    }
  }
}

/** 结果不明后占用保留到执行期限之后这么久（安全过期：服务方声明的超时已过，远端已停止）。 */
export const UNKNOWN_HOLD_GRACE_MS = 60_000;

/**
 * 保留 Agent 并发占用到安全过期（10 REQ-002：直到调用终态或安全过期并核对）：
 * 有效租约延长到“远端最晚可能结束时刻（每次发送单调推进）与执行期限的较晚者 + 宽限”；已转为待核对的保持不变，
 * 之后由恢复器在安全过期后释放（CR 第 2 轮 I-03、第 3 轮 N-03）。也用于异步受理后保留占用。
 */
export async function holdUntilSafeExpiry(tx: Tx, invocationId: string, token: bigint | null) {
  if (token === null) return;
  await tx.$executeRaw`
    UPDATE service_leases SET expires_at = GREATEST(
      expires_at,
      (SELECT GREATEST(deadline, COALESCE(remote_end_at, deadline))
         FROM agent_invocations WHERE id = ${invocationId})
        + ${UNKNOWN_HOLD_GRACE_MS} * interval '1 millisecond')
    WHERE invocation_id = ${invocationId} AND fencing_token = ${token} AND status = 'ACTIVE'`;
}

/** 安全过期时刻（与 holdUntilSafeExpiry 同一口径，恢复器判断能否释放待核对占用）。 */
export function safeExpiryOf(inv: { deadline: Date; remoteEndAt: Date | null }): number {
  return Math.max(inv.deadline.getTime(), inv.remoteEndAt?.getTime() ?? 0) + UNKNOWN_HOLD_GRACE_MS;
}

/** 本方没有请求在途时：确定未执行的释放占用；可能已执行的保留到安全过期（N-02）。 */
export async function releaseOrHold(
  tx: Tx,
  invocationId: string,
  token: bigint | null,
  mayHaveExecuted: boolean,
) {
  if (mayHaveExecuted) await holdUntilSafeExpiry(tx, invocationId, token);
  else await releaseAnyLease(tx, invocationId, token);
}

export interface PreparedOutput {
  outputText: string | null;
  outputKey: string | null;
  output: Prisma.InputJsonValue;
  artifacts: Prisma.InputJsonValue;
  simulated: boolean | null;
}

/** 同步输出：≤ 256 KB 存库，超出转存对象存储（REQ-006.03）。在事务外调用。 */
export async function prepareOutput(
  deps: ExecDeps,
  outcome: InvocationSucceeded,
): Promise<PreparedOutput> {
  const { text, artifacts, simulated: _s, ...rest } = outcome.output;
  let outputText: string | null = text;
  let outputKey: string | null = null;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > JOB_LIMITS.maxOutputBytes) {
    outputKey = generateKey('outputs');
    await deps.storage.put(outputKey, Buffer.from(text, 'utf8'), {
      contentType: 'text/plain; charset=utf-8',
      size: bytes,
    });
    outputText = null;
  }
  return {
    outputText,
    outputKey,
    output: {
      ...rest,
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    } as Prisma.InputJsonValue,
    artifacts: artifacts as unknown as Prisma.InputJsonValue,
    simulated: outcome.simulated,
  };
}

/**
 * 写回的来源条件（CR）：Worker 只能从自己持有的状态推进（同步写回 SENT、轮询 ACCEPTED + 当前序号），
 * UNKNOWN → 终态只开放给核对流程（18）；条件不满足时只记录为迟到观测。
 */
export type Expect = Record<string, unknown>;

interface InvRef {
  id: string;
  nodeRunId: string;
  nodeKey: string;
  leaseFence: bigint | null;
}

/**
 * 成功：调用与节点成功、产物交给 14 入库、释放占用；单节点 Run 成功、任务待验收（冻结保持到验收）。
 * 已请求取消的 Run 以取消收尾，结果保留为记录、不计费（待确认 3）。
 * 调用已是终态（例如已判定为未知或失败）时只记录为迟到结果，不改变状态（REQ-004）。
 */
export async function completeSuccess(
  tx: Tx,
  run: runs.LockedRun,
  inv: InvRef,
  out: PreparedOutput,
  expect: Expect = {},
): Promise<'succeeded' | 'cancelled' | 'late'> {
  const now = new Date();
  const ok = await runs.transition(
    tx,
    'invocation',
    inv.id,
    'SUCCEEDED',
    { finishedAt: now, nextPollAt: null },
    expect,
  );
  if (!ok) {
    await recordLate(tx, run.id, inv.id, { kind: 'succeeded', simulated: out.simulated });
    return 'late';
  }
  await runs.transition(tx, 'nodeRun', inv.nodeRunId, 'SUCCEEDED', {
    finishedAt: now,
    outputText: out.outputText,
    outputKey: out.outputKey,
    output: out.output,
    artifacts: out.artifacts,
    simulated: out.simulated,
  });
  await runs.appendRunEvent(tx, run.id, 'node.completed', { nodeId: inv.nodeKey });
  if (Array.isArray(out.artifacts) && out.artifacts.length > 0)
    await runs.enqueueOutbox(
      tx,
      'artifact-ingest',
      { kind: 'artifact-ingest', nodeRunId: inv.nodeRunId },
      `artifact:${inv.nodeRunId}`,
    );
  await releaseAnyLease(tx, inv.id, inv.leaseFence);
  if (run.status === 'CANCEL_REQUESTED') {
    await runs.cancelRun(tx, run);
    return 'cancelled';
  }
  await runs.succeedRun(tx, run);
  return 'succeeded';
}

/** 失败（确定未交付）：调用失败、释放占用；Run 失败并全部释放冻结（已请求取消的以取消收尾）。 */
export async function completeFailure(
  tx: Tx,
  run: runs.LockedRun,
  inv: InvRef,
  f: Pick<InvocationFailure, 'class' | 'code' | 'message'>,
  expect: Expect = {},
): Promise<void> {
  const ok = await runs.transition(
    tx,
    'invocation',
    inv.id,
    'FAILED',
    {
      finishedAt: new Date(),
      nextPollAt: null,
      errorClass: f.class,
      errorCode: f.code,
      errorMessage: f.message,
    },
    expect,
  );
  if (!ok) {
    await recordLate(tx, run.id, inv.id, { kind: 'failed', code: f.code });
    return;
  }
  await releaseAnyLease(tx, inv.id, inv.leaseFence);
  if (run.status === 'CANCEL_REQUESTED') await runs.cancelRun(tx, run);
  else await runs.failRun(tx, run, { errorCode: f.code, message: f.message });
}

/**
 * 结果不明（REQ-008）：调用 UNKNOWN、Run UNKNOWN_OUTCOME，冻结保持，进入人工核对（18）；
 * 不自动换服务、不重复收费。远端可能仍在执行，并发占用保留到安全过期（不立即释放）。
 */
export async function markUncertain(
  tx: Tx,
  run: runs.LockedRun,
  inv: InvRef,
  f: Pick<InvocationFailure, 'class' | 'code' | 'message'>,
  expect: Expect = {},
): Promise<boolean> {
  const ok = await runs.transition(
    tx,
    'invocation',
    inv.id,
    'UNKNOWN',
    { nextPollAt: null, errorClass: f.class, errorCode: f.code, errorMessage: f.message },
    expect,
  );
  if (!ok) return false;
  await holdUntilSafeExpiry(tx, inv.id, inv.leaseFence);
  await runs.appendRunEvent(tx, run.id, 'invocation.uncertain', {
    nodeId: inv.nodeKey,
    errorCode: f.code,
    message: f.message,
  });
  await runs.markUnknown(tx, run, { errorCode: f.code, message: f.message });
  return true;
}

async function recordLate(
  tx: Tx,
  runId: string,
  invocationId: string,
  result: Record<string, unknown>,
) {
  await tx.agentInvocation.update({
    where: { id: invocationId },
    data: { lateResult: { ...result, at: new Date().toISOString() } as Prisma.InputJsonValue },
  });
  await runs.appendRunEvent(tx, runId, 'invocation.late_result', {
    message: '终态后收到的结果，仅记录为观测',
  });
}
