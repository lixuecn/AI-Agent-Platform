import type { InvocationFailure, InvocationSucceeded } from '@agent-studio/agent-gateway';
import { ARTIFACT_LIMITS, JOB_LIMITS } from '@agent-studio/contracts';
import { generateKey } from '@agent-studio/agent-runtime';
import { type Prisma, runs, type TransactionClient } from '@agent-studio/database';
import { sanitizeFilename } from '@agent-studio/tools';
import {
  LeaseError,
  releaseLease,
  releaseReconciledLease,
} from '@agent-studio/service-governance';
import type { ExecDeps } from './deps.js';
import { deferOrFailNode } from './failover.js';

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
 * UNKNOWN → 终态只开放给核对流程（18，以 status UNKNOWN 为条件）；条件不满足时只记录为迟到观测。
 */
export type Expect = Record<string, unknown>;

interface InvRef {
  id: string;
  nodeRunId: string;
  nodeKey: string;
  leaseFence: bigint | null;
}

/**
 * 成功：调用成功、释放占用。
 * - 没有产物：节点成功；单节点 Run 成功、任务待验收（冻结保持到验收）。
 * - 有产物（14 REQ-001.01）：节点保持执行中（子状态“产物处理中”），写入产物记录（PENDING，不可见）并投递 artifact-ingest；
 *   全部入库成功后才推进节点与 Run（见 artifacts.ts）。超过数量上限直接按产物被拒处理（节点失败、不计费）。
 * 已请求取消的 Run 以取消收尾，结果保留为记录、不计费（待确认 3），产物不再入库。
 * 调用已是终态（例如已判定为未知或失败）时只记录为迟到结果，不改变状态（REQ-004）。
 */
export async function completeSuccess(
  tx: Tx,
  run: runs.LockedRun,
  inv: InvRef,
  out: PreparedOutput,
  expect: Expect = {},
): Promise<'succeeded' | 'processing' | 'failed' | 'cancelled' | 'late'> {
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
  await releaseAnyLease(tx, inv.id, inv.leaseFence);
  const outputs = {
    outputText: out.outputText,
    outputKey: out.outputKey,
    output: out.output,
    artifacts: out.artifacts,
    simulated: out.simulated,
  };
  const declared = Array.isArray(out.artifacts)
    ? (out.artifacts as unknown as DeclaredArtifact[])
    : [];
  // 已请求取消、或因取消转入结果不明（18 核对成功）：结果只保留为记录，产物不入库。
  // 节点记为 CANCELLED 而不是 SUCCEEDED——部分交付、结算与奖励只按 SUCCEEDED 节点计算，
  // 取消后才拿到的结果不能计入交付（18 CR S-02）
  if (run.status === 'CANCEL_REQUESTED' || runs.isCancelOutcome(run)) {
    await tx.nodeRun.update({ where: { id: inv.nodeRunId }, data: outputs });
    if (
      await runs.transition(tx, 'nodeRun', inv.nodeRunId, 'CANCELLED', {
        finishedAt: now,
        errorCode: 'RESULT_AFTER_CANCEL',
        errorMessage: '取消后收到的结果，仅作记录，不计入交付',
      })
    )
      await runs.appendRunEvent(tx, run.id, 'node.cancelled', {
        nodeId: inv.nodeKey,
        errorCode: 'RESULT_AFTER_CANCEL',
        message: '取消后收到的结果，仅作记录，不计入交付',
      });
    if (run.status === 'CANCEL_REQUESTED') await runs.cancelRun(tx, run);
    else await runs.settleUnknownRun(tx, run);
    return 'cancelled';
  }
  if (declared.length === 0) {
    await runs.transition(tx, 'nodeRun', inv.nodeRunId, 'SUCCEEDED', {
      finishedAt: now,
      ...outputs,
    });
    await runs.appendRunEvent(tx, run.id, 'node.completed', { nodeId: inv.nodeKey });
    // 单服务任务 Run 成功；模板任务交给编排器推进（15）；结果不明的 Run 按 18 收尾规则
    await runs.afterNodeSucceeded(tx, run, inv.nodeRunId);
    return 'succeeded';
  }
  await tx.nodeRun.update({ where: { id: inv.nodeRunId }, data: outputs });
  if (declared.length > ARTIFACT_LIMITS.maxPerInvocation) {
    await runs.failNode(
      tx,
      run,
      { id: inv.nodeRunId, nodeKey: inv.nodeKey },
      {
        errorCode: 'ARTIFACT_REJECTED',
        message: `产物数量 ${declared.length} 超过上限 ${ARTIFACT_LIMITS.maxPerInvocation}`,
      },
    );
    return 'failed';
  }
  const { agentVersionId } = await tx.agentInvocation.findUniqueOrThrow({
    where: { id: inv.id },
    select: { agentVersionId: true },
  });
  await tx.artifact.createMany({
    data: declared.map((a, ordinal) => ({
      ownerId: run.ownerId,
      runId: run.id,
      nodeRunId: inv.nodeRunId,
      invocationId: inv.id,
      ordinal,
      sourceAgentVersionId: agentVersionId,
      declaredType: a.type,
      declaredMime: a.mimeType,
      name: artifactName(a, ordinal),
      sourceUrl: a.url,
    })),
    skipDuplicates: true,
  });
  await runs.appendRunEvent(tx, run.id, 'node.artifacts_processing', {
    nodeId: inv.nodeKey,
    count: declared.length,
  });
  await runs.enqueueOutbox(
    tx,
    'artifact-ingest',
    { kind: 'artifact-ingest', nodeRunId: inv.nodeRunId },
    `artifact:${inv.nodeRunId}`,
  );
  return 'processing';
}

interface DeclaredArtifact {
  type: string;
  mimeType: string;
  url: string;
  name?: string;
}

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/pdf': 'pdf',
};

/** 产物文件名：服务方给的名字只取文件名部分并清洗（不可信），没有时按序号与类型生成。 */
export function artifactName(a: { name?: string; mimeType: string }, ordinal: number): string {
  const fallback = `artifact-${ordinal + 1}.${EXT[a.mimeType.split(';')[0]!.trim().toLowerCase()] ?? 'bin'}`;
  return a.name ? sanitizeFilename(a.name, fallback) : fallback;
}

/**
 * 失败（确定未交付）：调用失败、释放占用；Run 失败并全部释放冻结（已请求取消的以取消收尾）。
 * 21：符合条件时改为故障切换（见 failover.ts），节点暂不结束。
 */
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
  if (run.status === 'CANCEL_REQUESTED') {
    // 模板任务：先把本节点记为失败，取消收尾按 13 规则（其他节点仍在途时等它们结束）
    if (
      runs.isWorkflowRun(run) &&
      (await runs.transition(tx, 'nodeRun', inv.nodeRunId, 'FAILED', {
        finishedAt: new Date(),
        errorCode: f.code,
        errorMessage: f.message,
      }))
    )
      // 节点终态都有对应事件（CR I-05）：运行图与日志一致
      await runs.appendRunEvent(tx, run.id, 'node.failed', {
        nodeId: inv.nodeKey,
        errorCode: f.code,
        message: f.message,
      });
    await runs.cancelRun(tx, run);
  } else
    // 21：确定未交付 → 可以切换时投递故障切换（节点暂不结束），否则按原失败处理
    await deferOrFailNode(
      tx,
      run,
      { id: inv.nodeRunId, nodeKey: inv.nodeKey },
      { errorCode: f.code, message: f.message },
      inv.id,
    );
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
  // 21：结果不明计入熔断失败，但不切换（REQ-002）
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
