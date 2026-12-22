import { createHash, randomUUID } from 'node:crypto';
import type { InvocationFailure, InvocationOutcome } from '@agent-studio/agent-gateway';
import { signedAttachmentUrl } from '@agent-studio/agent-runtime';
import {
  type DataRecipient,
  JOB_LIMITS,
  type ProtocolAttachment,
  retryDelayMs,
} from '@agent-studio/contracts';
import { registry, runs } from '@agent-studio/database';
import {
  acquireLease,
  assertFence,
  LeaseError,
  renewLease,
  takeoverLease,
} from '@agent-studio/service-governance';
import type { ExecDeps } from './deps.js';
import { alertCredential, targetOf } from './deps.js';
import {
  completeFailure,
  completeSuccess,
  holdUntilSafeExpiry,
  markUncertain,
  prepareOutput,
  releaseOrHold,
} from './finalize.js';

/**
 * Worker 存活租约：与业务执行期限分离（CR）。调用在途时每 LEASE_HEARTBEAT_MS 续期一次；
 * Worker 中断后租约在一分钟内过期，恢复器仍能在执行期限内按同一幂等键重放核对。
 */
export const LEASE_TTL_MS = 60_000;
const LEASE_HEARTBEAT_MS = 20_000;

export async function loadNode(deps: ExecDeps, nodeRunId: string) {
  return deps.db.nodeRun.findUnique({
    where: { id: nodeRunId },
    include: {
      invocation: true,
      run: { include: { job: true, consent: true } },
      assignment: {
        include: {
          subtask: true,
          agentVersion: { include: { endpoint: true, capabilities: true } },
        },
      },
    },
  });
}
type LoadedNode = NonNullable<Awaited<ReturnType<typeof loadNode>>>;

export type DispatchResult =
  | 'skipped'
  | 'saturated'
  | 'cancelled'
  | 'failed'
  | 'succeeded'
  | 'processing'
  | 'accepted'
  | 'retry'
  | 'unknown'
  | 'late'
  | 'stale';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

type Inv = NonNullable<LoadedNode['invocation']>;

/**
 * 统一失败收尾（本次未发出调用前的失败：不可执行、满载超时、次数用尽、准备失败）。
 * 以读取到的调用状态与尝试序号做条件认领：期间已被其他投递推进（例如已 SENT）则什么都不做（CR）。
 * 此前尝试可能已被执行时不能按"确定未执行"释放冻结，转为结果不明（REQ-008）。
 */
export async function failBeforeSend(
  deps: ExecDeps,
  node: LoadedNode,
  inv: Inv,
  code: string,
  message: string,
): Promise<'failed' | 'cancelled' | 'unknown' | 'skipped'> {
  return deps.db.$transaction(async (tx) => {
    const run = await runs.lockRun(tx, node.runId);
    if (!run) return 'skipped' as const;
    // 可能已执行的调用在退避期间仍保留占用（N-02）：转结果不明时继续保留到安全过期
    const ref = {
      id: inv.id,
      nodeRunId: node.id,
      nodeKey: node.nodeKey,
      leaseFence: inv.mayHaveExecuted ? inv.leaseFence : null,
    };
    if (inv.mayHaveExecuted) {
      const ok = await markUncertain(
        tx,
        run,
        ref,
        {
          class: 'UNKNOWN',
          code: code as InvocationFailure['code'],
          message: `${message}；此前的尝试可能已被执行，结果待核对`,
        },
        { status: inv.status, attemptCount: inv.attemptCount },
      );
      return ok ? ('unknown' as const) : ('skipped' as const);
    }
    const ok = await runs.transition(
      tx,
      'invocation',
      inv.id,
      'FAILED',
      { finishedAt: new Date(), errorCode: code, errorMessage: message },
      { status: inv.status, attemptCount: inv.attemptCount },
    );
    if (!ok) return 'skipped' as const;
    if (run.status === 'CANCEL_REQUESTED') {
      await runs.cancelRun(tx, run);
      return 'cancelled' as const;
    }
    await runs.failRun(tx, run, { errorCode: code, message });
    return 'failed' as const;
  });
}

/**
 * agent-dispatch（13 DES-005）：取得并发租约 → 持久化 Invocation/Attempt 为 SENT（带 fencing token）
 * → 09 网关调用 → 按结果推进。每一步都以 Run 行锁 + 条件更新保证幂等，重复投递不会重复调用。
 */
export async function dispatchNode(deps: ExecDeps, nodeRunId: string): Promise<DispatchResult> {
  const { db, logger } = deps;
  const node = await loadNode(deps, nodeRunId);
  if (!node) return 'skipped';
  const run = node.run;
  if (!['READY', 'RUNNING'].includes(node.status)) return 'skipped';
  if (
    run.status === 'CANCEL_REQUESTED' &&
    (!node.invocation ||
      node.invocation.status === 'PREPARED' ||
      node.invocation.status === 'RETRY_WAIT')
  ) {
    const end = await db.$transaction(async (tx) => {
      const r = await runs.lockRun(tx, run.id);
      return r?.status === 'CANCEL_REQUESTED' ? runs.cancelRun(tx, r) : null;
    });
    return end === 'UNKNOWN_OUTCOME' ? 'unknown' : 'cancelled';
  }
  if (!['QUEUED', 'RETRY_WAIT', 'RUNNING'].includes(run.status)) return 'skipped';

  const version = node.assignment.agentVersion;
  const target = targetOf(version, node.assignment.subtask.capabilityId);
  const limitMs = Math.min(target.timeoutSeconds * 1000, JOB_LIMITS.maxDeadlineMs);

  // 调用记录：调用前持久化（幂等键 = invocationId，所有尝试不变）
  let inv = node.invocation;
  if (!inv) {
    // 在 Run 行锁内创建：取消提交之后不会再留下属于已取消 Run 的调用记录（CR 第 3 轮 S-02）
    const id = randomUUID();
    const created = await db.$transaction(async (tx) => {
      const r = await runs.lockRun(tx, run.id);
      if (!r || !['QUEUED', 'RETRY_WAIT', 'RUNNING'].includes(r.status)) return false;
      await tx.agentInvocation.createMany({
        data: [
          {
            id,
            nodeRunId,
            agentId: version.agentId,
            agentVersionId: version.id,
            idempotencyKey: id,
            inputDigest: digest(run.job.input),
            deadline: new Date(Date.now() + limitMs),
          },
        ],
        skipDuplicates: true,
      });
      return true;
    });
    if (!created) return 'skipped';
    inv = await db.agentInvocation.findUniqueOrThrow({ where: { nodeRunId } });
  }
  if (inv.status !== 'PREPARED' && inv.status !== 'RETRY_WAIT') return 'skipped';
  // 提前或重复的投递不能跳过退避（Retry-After）：严格按 nextRetryAt 判断，
  // 提前到达的按剩余时间重新排队（同一排期去重，重复投递不会叠加；CR 第 2 轮 I-01）
  if (inv.status === 'RETRY_WAIT' && inv.nextRetryAt) {
    const remaining = inv.nextRetryAt.getTime() - Date.now();
    if (remaining > 0) {
      await runs.enqueueOutbox(
        db,
        'agent-dispatch',
        { kind: 'dispatch', nodeRunId },
        `dispatch:${nodeRunId}:a${inv.attemptCount + 1}:at${inv.nextRetryAt.getTime()}`,
        remaining,
      );
      return 'skipped';
    }
  }
  if (inv.attemptCount >= JOB_LIMITS.maxAttempts)
    return failBeforeSend(
      deps,
      node,
      inv,
      inv.errorCode ?? 'AGENT_RETRY_EXHAUSTED',
      '已达到最大尝试次数',
    );
  if (inv.attemptCount > 0 && inv.deadline.getTime() <= Date.now())
    return failBeforeSend(deps, node, inv, 'AGENT_TIMEOUT', '已超过执行期限');

  // 派发前再次判定可执行（受理后服务可能被禁用、暂停或凭据被撤销）
  const exec = await registry.resolveExecutableVersion(db, version.agentId, {
    version: version.version,
    viewerId: run.job.ownerId,
  });
  if (!exec.ok)
    return failBeforeSend(
      deps,
      node,
      inv,
      'AGENT_NOT_EXECUTABLE',
      `服务当前不可执行（${exec.reason}）`,
    );

  // 发送前准备（附件签名）放在认领 SENT 之前：准备失败确定未发出请求（CR）
  const recipients = (run.consent?.recipients ?? []) as unknown as DataRecipient[];
  const recipient = recipients.find(
    (r) => r.agentId.toLowerCase() === version.agentId.toLowerCase(),
  );
  // 签发时刻沿用上一次实际发送用的签发时刻（随 SENT 持久化，重新签发后随之更新，CR 第 3 轮 N-06）；
  // 首次发送取当前时刻，满载等待不消耗有效期（CR 第 2 轮 I-04）。旧记录回退到首个 Attempt 的开始时间
  const firstAttempt =
    inv.attemptCount > 0 && !inv.attachmentsSignedAt
      ? await db.invocationAttempt.findUnique({
          where: { invocationId_attemptNo: { invocationId: inv.id, attemptNo: 1 } },
          select: { startedAt: true },
        })
      : null;
  const anchor = inv.attachmentsSignedAt ?? firstAttempt?.startedAt ?? new Date();
  let signed: Awaited<ReturnType<typeof signAttachments>>;
  try {
    signed = await signAttachments(deps, recipient, anchor);
  } catch (e) {
    logger.error({ err: (e as Error).message, invocationId: inv.id }, 'attachment prepare failed');
    return failBeforeSend(deps, node, inv, 'ATTACHMENT_UNAVAILABLE', '附件读取地址准备失败');
  }
  // 原地址已不足以覆盖下载而此前尝试可能已执行：换地址重放会与服务方的同键记录冲突，转为结果不明核对
  const { attachments, resigned, issuedAt } = signed;
  if (resigned && inv.mayHaveExecuted)
    return failBeforeSend(
      deps,
      node,
      inv,
      'ATTACHMENT_URL_EXPIRED',
      '附件读取地址已过期，无法按原请求重放',
    );

  // 并发租约（10）：满载时有期限地延迟重新排队
  // 可能已执行的调用仍保留着上一次的占用：原子接管（换新 token），不重新计数（CR 第 3 轮 N-02）
  let token: bigint;
  try {
    const leaseParams = {
      invocationId: inv.id,
      agentId: version.agentId,
      agentVersionId: version.id,
      ttlMs: LEASE_TTL_MS,
    };
    // 调用记录上有 token 就先尝试接管（只有仍占用且 token 一致时才成功），否则正常获取
    const taken =
      inv.leaseFence !== null
        ? await takeoverLease(db, { ...leaseParams, expectedToken: inv.leaseFence })
        : null;
    const lease = taken ?? (await acquireLease(db, leaseParams));
    token = lease.fencingToken;
  } catch (e) {
    if (!(e instanceof LeaseError)) throw e;
    if (e.code === 'LEASE_HELD') return 'skipped';
    if (e.code === 'SATURATED') {
      const waited = Date.now() - (node.readyAt ?? node.createdAt).getTime();
      if (waited >= JOB_LIMITS.saturationWaitMs)
        return failBeforeSend(deps, node, inv, 'AGENT_SATURATED', '服务持续满载，等待超时');
      await runs.enqueueOutbox(
        db,
        'agent-dispatch',
        { kind: 'dispatch', nodeRunId },
        `dispatch:${nodeRunId}:sat:${Date.now()}`,
        JOB_LIMITS.saturationRetryMs,
      );
      return 'saturated';
    }
    return failBeforeSend(deps, node, inv, 'AGENT_NOT_EXECUTABLE', e.message);
  }

  // 持久化 SENT（Run 行锁内检查取消：取消请求之后不再发起新调用）
  const attemptNo = inv.attemptCount + 1;
  const requestId = randomUUID();
  const invId = inv.id;
  const seen = { status: inv.status, attemptCount: inv.attemptCount };
  const mayHaveExecuted = inv.mayHaveExecuted;
  const firstSend = inv.attemptCount === 0;
  const deadline = firstSend ? new Date(Date.now() + limitMs) : inv.deadline;
  // 远端可能执行到的最晚时刻：本次发送 + 服务超时，只前进不后退（N-03）
  const sendEnd = Date.now() + target.timeoutSeconds * 1000;
  const remoteEndAt = new Date(Math.max(sendEnd, inv.remoteEndAt?.getTime() ?? 0));
  const started = await db.$transaction(async (tx) => {
    const r = await runs.lockRun(tx, run.id);
    if (!r) return 'skipped' as const;
    if (r.status === 'CANCEL_REQUESTED') {
      await releaseOrHold(tx, invId, token, mayHaveExecuted);
      const end = await runs.cancelRun(tx, r);
      return end === 'UNKNOWN_OUTCOME' ? ('unknown' as const) : ('cancelled' as const);
    }
    if (!['QUEUED', 'RETRY_WAIT', 'RUNNING'].includes(r.status)) {
      await releaseOrHold(tx, invId, token, mayHaveExecuted);
      return 'skipped' as const;
    }
    await assertFence(tx, invId, token);
    // 条件认领：只从读取到的状态与尝试序号推进，过时投递认领不到（CR）
    const sent = await runs.transition(
      tx,
      'invocation',
      invId,
      'SENT',
      {
        leaseFence: token,
        attemptCount: attemptNo,
        sentAt: new Date(),
        nextRetryAt: null,
        deadline,
        remoteEndAt,
        ...(attachments ? { attachmentsSignedAt: issuedAt } : {}),
      },
      seen,
    );
    if (!sent) {
      await releaseOrHold(tx, invId, token, mayHaveExecuted);
      return 'skipped' as const;
    }
    if (r.status === 'QUEUED') {
      await runs.transition(tx, 'run', r.id, 'RUNNING', { startedAt: new Date() });
      await runs.transition(tx, 'job', r.jobId, 'RUNNING');
      await runs.appendRunEvent(tx, r.id, 'run.started', { status: 'RUNNING' });
    } else if (r.status === 'RETRY_WAIT') {
      await runs.transition(tx, 'run', r.id, 'RUNNING');
    }
    if (await runs.transition(tx, 'nodeRun', nodeRunId, 'RUNNING', { startedAt: new Date() }))
      await runs.appendRunEvent(tx, r.id, 'node.started', { nodeId: node.nodeKey });
    await tx.taskAssignment.updateMany({
      where: { id: node.assignmentId, status: 'ACCEPTED' },
      data: { status: 'DISPATCHED' },
    });
    await tx.invocationAttempt.create({
      data: {
        invocationId: invId,
        attemptNo,
        requestId,
        ...(firstSend ? { startedAt: anchor } : {}),
      },
    });
    await runs.appendRunEvent(tx, r.id, 'invocation.sent', { nodeId: node.nodeKey, attemptNo });
    return 'sent' as const;
  });
  if (started !== 'sent') return started;
  // 已发出的事件立即通知（14 CR I-07）：不必等整个调用结束，在线页面 2 秒内可见
  await deps.notify?.(node.runId);

  // 调用（09）：只发送用户确认过的接收方与附件。在途期间心跳续租，续租失败说明已失去所有权
  const t0 = Date.now();
  // 写结果前先停心跳并等在途续期结束：否则晚到的续期可能在结果事务之后提交（CR 第 2 轮 I-02）
  // 同一时刻只有一个续期请求在途，停止时等它结束即可（N-07）
  let renewing: Promise<unknown> | null = null;
  const heartbeat = setInterval(() => {
    if (renewing) return;
    renewing = renewLease(db, invId, token, LEASE_TTL_MS)
      .catch((e: Error) =>
        logger.warn({ err: e.message, invocationId: invId }, 'lease renew failed'),
      )
      .finally(() => {
        renewing = null;
      });
  }, LEASE_HEARTBEAT_MS);
  heartbeat.unref();
  const stopHeartbeat = async () => {
    clearInterval(heartbeat);
    if (renewing) await renewing;
  };
  let outcome: InvocationOutcome;
  try {
    outcome = await deps.gateway.invoke({
      target,
      invocationId: invId,
      idempotencyKey: inv.idempotencyKey,
      requestId,
      input: run.job.input as Record<string, unknown>,
      attachments,
      jobId: run.jobId,
      runId: run.id,
      nodeId: node.nodeKey,
      outboundConsent: !!recipient,
      signal: AbortSignal.timeout(target.timeoutSeconds * 1000 + 5_000),
    });
  } catch (e) {
    // 网关自身不抛业务错误；这里兜底为结果不明（请求可能已发出）
    logger.error({ err: (e as Error).message, invocationId: invId }, 'gateway invoke threw');
    outcome = {
      kind: 'failed',
      class: 'UNKNOWN',
      code: 'AGENT_NETWORK_ERROR',
      message: '调用过程中发生内部错误，结果不明',
      mayHaveExecuted: true,
      autoRetry: false,
    };
  }
  const latencyMs = Date.now() - t0;
  alertCredential(logger, outcome, {
    agentId: version.agentId,
    agentVersionId: version.id,
    invocationId: invId,
    phase: 'invoke',
  });
  const ref = { id: invId, nodeRunId, nodeKey: node.nodeKey, leaseFence: token };

  try {
    const prepared = outcome.kind === 'succeeded' ? await prepareOutput(deps, outcome) : null;
    await stopHeartbeat();
    return await db.$transaction(async (tx) => {
      const r = await runs.lockRun(tx, run.id);
      if (!r) return 'skipped' as const;
      // 旧持有者（租约已过期或被取代）的写入被拒绝（AT-17）
      await assertFence(tx, invId, token);
      await tx.invocationAttempt.update({
        where: { invocationId_attemptNo: { invocationId: invId, attemptNo } },
        data: {
          finishedAt: new Date(),
          latencyMs,
          statusCode:
            outcome.kind === 'failed'
              ? (outcome.httpStatus ?? null)
              : outcome.kind === 'accepted'
                ? 202
                : 200,
          errorClass: outcome.kind === 'failed' ? outcome.class : null,
          errorCode: outcome.kind === 'failed' ? outcome.code : null,
        },
      });
      const own = { status: 'SENT', attemptCount: attemptNo };
      if (outcome.kind === 'succeeded') return completeSuccess(tx, r, ref, prepared!, own);
      if (outcome.kind === 'accepted') {
        const due = new Date(Date.now() + outcome.pollAfterMs);
        const ok = await runs.transition(
          tx,
          'invocation',
          invId,
          'ACCEPTED',
          {
            externalTaskId: outcome.externalTaskId,
            pollAfterMs: outcome.pollAfterMs,
            nextPollAt: due,
          },
          own,
        );
        if (!ok) return 'late' as const;
        // 异步受理：释放 Worker，但保留 Agent 并发占用到执行期限
        await holdUntilSafeExpiry(tx, invId, token);
        await runs.transition(tx, 'nodeRun', nodeRunId, 'WAITING_EXTERNAL');
        if (r.status === 'RUNNING') await runs.transition(tx, 'run', r.id, 'WAITING_EXTERNAL');
        await runs.appendRunEvent(tx, r.id, 'invocation.accepted', {
          nodeId: node.nodeKey,
          attemptNo,
        });
        await runs.enqueueOutbox(
          tx,
          'agent-status',
          { kind: 'status', invocationId: invId, pollNo: 1 },
          `status:${invId}:1`,
          outcome.pollAfterMs,
        );
        return 'accepted' as const;
      }
      return handleFailure(tx, r, ref, outcome, attemptNo, deadline, mayHaveExecuted);
    });
  } catch (e) {
    if (e instanceof LeaseError) {
      logger.warn({ invocationId: invId }, 'stale lease, result discarded for reconciliation');
      return 'stale';
    }
    throw e;
  } finally {
    await stopHeartbeat();
  }
}

async function handleFailure(
  tx: Parameters<typeof completeFailure>[0],
  run: runs.LockedRun,
  inv: Parameters<typeof completeFailure>[2],
  f: InvocationFailure,
  attemptNo: number,
  deadline: Date,
  priorMayHaveExecuted: boolean,
): Promise<DispatchResult> {
  const mayHaveExecuted = priorMayHaveExecuted || f.mayHaveExecuted;
  const canRetry =
    f.autoRetry &&
    attemptNo < JOB_LIMITS.maxAttempts &&
    run.status === 'RUNNING' &&
    deadline.getTime() > Date.now();
  if (canRetry) {
    const delay = retryDelayMs(attemptNo, f.retryAfterMs);
    const ok = await runs.transition(
      tx,
      'invocation',
      inv.id,
      'RETRY_WAIT',
      {
        nextRetryAt: new Date(Date.now() + delay),
        mayHaveExecuted,
        errorClass: f.class,
        errorCode: f.code,
        errorMessage: f.message,
      },
      { status: 'SENT', attemptCount: attemptNo },
    );
    if (!ok) return 'late';
    // 等待期间没有本方请求在途；但可能已执行时远端可能仍在执行：保留占用到安全过期，
    // 下次尝试原子接管（CR 第 3 轮 N-02）。确定未执行的才释放、下次重新获取。
    await releaseOrHold(tx, inv.id, inv.leaseFence, mayHaveExecuted);
    await runs.transition(tx, 'run', run.id, 'RETRY_WAIT');
    await runs.appendRunEvent(tx, run.id, 'invocation.retrying', {
      nodeId: inv.nodeKey,
      attemptNo,
      retryInMs: delay,
      errorCode: f.code,
    });
    await runs.enqueueOutbox(
      tx,
      'agent-dispatch',
      { kind: 'dispatch', nodeRunId: inv.nodeRunId },
      `dispatch:${inv.nodeRunId}:a${attemptNo + 1}`,
      delay,
    );
    return 'retry';
  }
  // 确定未交付：永久失败，或可重试但已用尽次数且对方确定未执行；
  // 此前任一尝试可能已执行时都不能确定未交付（CR：不因后一次 401/到期而误释放冻结）
  if (
    !priorMayHaveExecuted &&
    (f.class === 'FAILED_PERMANENT' || (f.class === 'RETRYABLE' && !f.mayHaveExecuted))
  ) {
    await completeFailure(tx, run, inv, f, { status: 'SENT', attemptCount: attemptNo });
    return run.status === 'CANCEL_REQUESTED' ? 'cancelled' : 'failed';
  }
  await markUncertain(tx, run, inv, f, { status: 'SENT', attemptCount: attemptNo });
  return 'unknown';
}

/**
 * 附件读取地址。签发时刻固定为调用创建时间、顺序固定为确认时的顺序：同一调用的重试在有效期内
 * 发送完全相同的请求体，服务方按请求摘要做的同键幂等不会误判为冲突（CR）。
 */
async function signAttachments(
  deps: ExecDeps,
  recipient: DataRecipient | undefined,
  anchor: Date,
): Promise<{ attachments: ProtocolAttachment[] | undefined; resigned: boolean; issuedAt: Date }> {
  const list = recipient?.attachments ?? [];
  if (list.length === 0) return { attachments: undefined, resigned: false, issuedAt: anchor };
  if (!deps.attachmentKey) throw new Error('未配置附件签名密钥');
  const rows = await deps.db.attachment.findMany({ where: { id: { in: list.map((a) => a.id) } } });
  // 固定签发时刻已不足以覆盖下载时间时只能重新签发（请求体随之变化，由调用方决定能否发送）
  const ttl = JOB_LIMITS.attachmentUrlTtlMs;
  const resigned = anchor.getTime() + ttl <= Date.now() + 60_000;
  const issuedAt = resigned ? Date.now() : anchor.getTime();
  const attachments = list.map(({ id }) => {
    const a = rows.find((r) => r.id.toLowerCase() === id.toLowerCase());
    if (!a) throw new Error(`附件 ${id} 已不存在`);
    return {
      name: a.filename,
      mimeType: a.contentType,
      size: a.size,
      url: signedAttachmentUrl(deps.attachmentKey!, deps.publicApiBaseUrl, a.id, ttl, issuedAt).url,
    };
  });
  return { attachments, resigned, issuedAt: new Date(issuedAt) };
}
