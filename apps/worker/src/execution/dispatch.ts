import { createHash, randomUUID } from 'node:crypto';
import {
  type InvocationFailure,
  type InvocationOutcome,
  schemaIssues,
} from '@agent-studio/agent-gateway';
import { signedArtifactUrl, signedAttachmentUrl } from '@agent-studio/agent-runtime';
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
  claimBreaker,
  LeaseError,
  renewLease,
  takeoverLease,
} from '@agent-studio/service-governance';
import type { ExecDeps } from './deps.js';
import { alertCredential, targetOf } from './deps.js';
import { deferOrFailNode } from './failover.js';
import type { NodeDefinition } from './orchestrator.js';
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
    // 21：确定未发出 → 可以切换时投递故障切换，否则按原失败处理
    await deferOrFailNode(
      tx,
      run,
      { id: node.id, nodeKey: node.nodeKey },
      { errorCode: code, message },
      inv.id,
    );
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
  // 15：模板节点使用冻结的执行定义：超时取定义与服务声明的较小者，输入取编排器按映射算出的输入
  const def = (node.definition ?? null) as NodeDefinition | null;
  if (def) target.timeoutSeconds = Math.min(target.timeoutSeconds, def.timeoutSeconds);
  // 远端可能执行到的最晚时刻按服务自身的超时计算（不受下面的总期限截断，保守占用）
  const remoteTimeoutS = target.timeoutSeconds;
  if (def && node.input === null) return 'skipped';
  // 模板任务失败中或已过总期限：不再发起新调用，交给编排器停止该节点（CR B-01、B-03）
  if (def && runs.isWorkflowFailing(run)) {
    await runs.enqueueAdvance(db, run.id, `stop:${nodeRunId}:${Math.floor(Date.now() / 60_000)}`);
    return 'skipped';
  }
  // 调用期限不超过工作流总期限（REQ-004.05）：重试与网关超时随之受限
  if (def && run.deadlineAt) {
    const leftS = Math.ceil((run.deadlineAt.getTime() - Date.now()) / 1000);
    target.timeoutSeconds = Math.max(1, Math.min(target.timeoutSeconds, leftS));
  }
  const limitMs = Math.min(target.timeoutSeconds * 1000, JOB_LIMITS.maxDeadlineMs);
  const nodeInput = (def ? node.input : run.job.input) as Record<string, unknown>;

  // 调用记录：调用前持久化（幂等键 = invocationId，所有尝试不变）
  let inv = node.invocation;
  if (!inv) {
    // 在 Run 行锁内创建：取消提交之后不会再留下属于已取消 Run 的调用记录（CR 第 3 轮 S-02）
    const id = randomUUID();
    const created = await db.$transaction(async (tx) => {
      const r = await runs.lockRun(tx, run.id);
      if (!r || !['QUEUED', 'RETRY_WAIT', 'RUNNING'].includes(r.status)) return false;
      // 锁内复核（R3-I02）：节点已被编排器停止、或模板任务已失败中/过期时不创建调用记录
      const cur = await tx.nodeRun.findUnique({
        where: { id: nodeRunId },
        select: { status: true, assignmentId: true },
      });
      if (!cur || !['READY', 'RUNNING'].includes(cur.status)) return false;
      // 21：读取后节点已切换到其他服务（改绑分配）→ 本次投递过期，不为旧服务创建调用（CR21 S-01）
      if (cur.assignmentId !== node.assignmentId) return false;
      if (def && runs.isWorkflowFailing(r)) {
        await runs.enqueueAdvance(tx, r.id, `stop:${nodeRunId}:${Math.floor(Date.now() / 60_000)}`);
        return false;
      }
      await tx.agentInvocation.createMany({
        data: [
          {
            id,
            nodeRunId,
            agentId: version.agentId,
            agentVersionId: version.id,
            idempotencyKey: id,
            inputDigest: digest(nodeInput),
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
  // 21：调用记录与读到的分配不一致（期间发生了切换）→ 过期投递，不认领熔断探测、不发出（CR21 S-01）
  if (inv.agentVersionId !== version.id) return 'skipped';
  // 提前或重复的投递不能跳过退避（Retry-After）：严格按 nextRetryAt 判断，
  // 提前到达的按剩余时间重新排队（同一排期去重，重复投递不会叠加；CR 第 2 轮 I-01）
  if (inv.status === 'RETRY_WAIT' && inv.nextRetryAt) {
    const remaining = inv.nextRetryAt.getTime() - Date.now();
    if (remaining > 0) {
      await runs.enqueueOutbox(
        db,
        'agent-dispatch',
        { kind: 'dispatch', nodeRunId },
        `dispatch:${nodeRunId}:i${inv.id}:a${inv.attemptCount + 1}:at${inv.nextRetryAt.getTime()}`,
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

  // 21 熔断：OPEN 不发出新调用；HALF_OPEN 只放行占到探测资格的调用（同一调用的重试仍放行）。
  // 确定未发出 → 节点按“确定未执行”处理，可触发故障切换
  if ((await claimBreaker(db, version.agentId, inv.id)) === 'open')
    return failBeforeSend(deps, node, inv, 'AGENT_CIRCUIT_OPEN', '服务熔断中，暂停分配新调用');

  // 发送前准备（附件签名）放在认领 SENT 之前：准备失败确定未发出请求（CR）
  const recipients = (run.consent?.recipients ?? []) as unknown as DataRecipient[];
  // 模板任务按节点确认（同一服务承担多个节点时各自的字段与附件不同）
  // 21：切换服务后同一节点有多个接收方，模板任务按节点 + 服务查找
  const sameAgent = (r: DataRecipient) => r.agentId.toLowerCase() === version.agentId.toLowerCase();
  const recipient = def
    ? recipients.find((r) => r.nodeId === node.nodeKey && sameAgent(r))
    : recipients.find(sameAgent);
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
  let sendInput = nodeInput;
  try {
    signed = await signAttachments(deps, recipient, anchor);
    // 上游产物引用：按同一签发时刻换成短期读取地址（重试发送同一请求体）；
    // 没有附件时按同一规则判断固定签发时刻是否仍足以覆盖下载，不足则重新签发
    if (hasArtifactRefs(node)) {
      if (!signed.attachments) {
        const resigned = anchor.getTime() + JOB_LIMITS.attachmentUrlTtlMs <= Date.now() + 60_000;
        signed = { ...signed, resigned, issuedAt: resigned ? new Date() : anchor };
      }
      sendInput = await withArtifactUrls(deps, node, nodeInput, signed.issuedAt);
    }
  } catch (e) {
    logger.error({ err: (e as Error).message, invocationId: inv.id }, 'attachment prepare failed');
    return failBeforeSend(deps, node, inv, 'ATTACHMENT_UNAVAILABLE', '附件读取地址准备失败');
  }
  // 含上游产物引用的请求：按实际发送的完整输入（含签名地址）做最终输入格式校验（CR I-01）
  if (def && hasArtifactRefs(node)) {
    const cap = version.capabilities.find((c) => c.capabilityId === def.capabilityId);
    const issues = cap ? schemaIssues(cap.inputSchema, sendInput) : [];
    if (issues.length > 0)
      return failBeforeSend(
        deps,
        node,
        inv,
        'INPUT_INVALID',
        `节点输入不符合服务的输入格式：${issues.slice(0, 3).join('；')}`.slice(0, 500),
      );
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
  const invVersionId = inv.agentVersionId;
  const trace = {
    requestId,
    jobId: run.jobId,
    runId: run.id,
    nodeId: node.nodeKey,
    invocationId: invId,
  };
  logger.info(trace, 'dispatch claimed');
  const seen = { status: inv.status, attemptCount: inv.attemptCount };
  const mayHaveExecuted = inv.mayHaveExecuted;
  const firstSend = inv.attemptCount === 0;
  let deadline = firstSend ? new Date(Date.now() + limitMs) : inv.deadline;
  // 远端可能执行到的最晚时刻：本次发送 + 服务超时，只前进不后退（N-03）
  const sendEnd = Date.now() + remoteTimeoutS * 1000;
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
    // 节点已被编排器停止派发（取消、跳过）：不再发出调用（15）
    const current = await tx.nodeRun.findUnique({
      where: { id: nodeRunId },
      select: { status: true, assignmentId: true },
    });
    // 21：节点已切换到其他服务，或读到的调用不属于当前分配的服务版本 → 过期投递，不发出（CR21 S-01）
    if (
      !current ||
      !['READY', 'RUNNING'].includes(current.status) ||
      current.assignmentId !== node.assignmentId ||
      invVersionId !== version.id
    ) {
      await releaseOrHold(tx, invId, token, mayHaveExecuted);
      return 'skipped' as const;
    }
    // 模板任务失败中（必需节点已失败，标记与节点失败同事务写入）或已过总期限：不发出调用（CR B-01、B-03）。
    // 调用保持未发出/等待重试，由编排器取消；此前可能已执行的转为结果不明
    if (runs.isWorkflowFailing(r)) {
      await releaseOrHold(tx, invId, token, mayHaveExecuted);
      await runs.enqueueAdvance(tx, r.id, `stop:${nodeRunId}:${Math.floor(Date.now() / 60_000)}`);
      return 'skipped' as const;
    }
    // 模板任务：持久化的调用期限按认领时刻截断到工作流总期限（CR 第 2 轮 R2-B01）
    if (def && r.deadlineAt && r.deadlineAt.getTime() < deadline.getTime()) deadline = r.deadlineAt;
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
        ...(attachments || hasArtifactRefs(node) ? { attachmentsSignedAt: issuedAt } : {}),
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
  // 模板任务：调用网关前按毫秒重算剩余期限（准备与通知耗时不突破总期限，R2-B01）。
  // 协议的 timeoutSeconds 为整数秒，不足 1 秒时声明 1 秒、由中止信号按毫秒截止
  let abortMs = target.timeoutSeconds * 1000 + 5_000;
  if (def) {
    const budgetMs = deadline.getTime() - Date.now();
    target.timeoutSeconds = Math.max(
      1,
      Math.min(target.timeoutSeconds, Math.floor(budgetMs / 1000)),
    );
    abortMs = Math.min(abortMs, budgetMs);
  }
  if (abortMs <= 0) {
    // 期限已到、请求尚未发出：确定未执行
    outcome = {
      kind: 'failed',
      class: 'FAILED_PERMANENT',
      code: 'AGENT_TIMEOUT',
      message: '工作流总期限已到，未发出请求',
      mayHaveExecuted: false,
      autoRetry: false,
    };
  } else
    try {
      logger.info(trace, 'invocation sending');
      outcome = await deps.gateway.invoke({
        target,
        invocationId: invId,
        idempotencyKey: inv.idempotencyKey,
        requestId,
        input: sendInput,
        attachments,
        jobId: run.jobId,
        runId: run.id,
        nodeId: node.nodeKey,
        outboundConsent: !!recipient,
        signal: AbortSignal.timeout(abortMs),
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
        // 模板任务的 Run 状态不随单个节点切换（其他分支可能仍在运行），保持 RUNNING
        if (r.status === 'RUNNING' && !runs.isWorkflowRun(r))
          await runs.transition(tx, 'run', r.id, 'WAITING_EXTERNAL');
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
        // 20：取消请求期间刚被受理的调用，同样向服务方发出取消请求
        if (r.status === 'CANCEL_REQUESTED') await runs.requestRemoteCancel(tx, r.id);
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
    // 模板任务失败中不再发起新调用（15 REQ-004.03）
    !runs.isWorkflowFailing(run) &&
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
    if (!runs.isWorkflowRun(run)) await runs.transition(tx, 'run', run.id, 'RETRY_WAIT');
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
      // 21：键含调用 ID：切换服务后新调用的重试序号与原调用相同，不能被去重吞掉（CR21 M-02）
      `dispatch:${inv.nodeRunId}:i${inv.id}:a${attemptNo + 1}`,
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

const hasArtifactRefs = (node: { inputArtifacts: unknown }) =>
  Array.isArray(node.inputArtifacts) && node.inputArtifacts.length > 0;

/**
 * 15：把节点输入中的产物字段换成上游产物的短期读取地址（只含编排器写入的产物 ID，
 * 用户输入里同名字段不会被当作产物引用）。签发时刻与附件一致，重试时请求体不变。
 */
async function withArtifactUrls(
  deps: ExecDeps,
  node: { inputArtifacts: unknown },
  input: Record<string, unknown>,
  issuedAt: Date,
): Promise<Record<string, unknown>> {
  const refs = (node.inputArtifacts ?? []) as { key: string; artifactIds: string[] }[];
  if (refs.length === 0) return input;
  if (!deps.artifactKey) throw new Error('未配置产物签名密钥');
  const ids = refs.flatMap((r) => r.artifactIds);
  const rows = await deps.db.artifact.findMany({
    where: { id: { in: ids }, scanStatus: 'CLEAN' },
    select: { id: true, name: true, mimeType: true, size: true },
  });
  const out = { ...input };
  for (const r of refs)
    out[r.key] = r.artifactIds.map((id) => {
      const a = rows.find((x) => x.id === id);
      if (!a) throw new Error(`上游产物 ${id} 已不可用`);
      return {
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        url: signedArtifactUrl(
          deps.artifactKey!,
          deps.publicApiBaseUrl,
          a.id,
          JOB_LIMITS.attachmentUrlTtlMs,
          issuedAt.getTime(),
        ).url,
      };
    });
  return out;
}
