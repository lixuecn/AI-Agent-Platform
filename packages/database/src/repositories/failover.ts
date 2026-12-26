import {
  DATA_SCOPE_ORDER,
  type DataRecipient,
  FAILOVER_LIMITS,
  platformFeeOf,
  type SwitchAgentView,
  type SwitchReason,
  type SwitchRequestStatus,
  type SwitchRequestView,
} from '@agent-studio/contracts';
import type { Prisma } from '../generated/prisma/client';
import { AcceptanceError, CreditsError } from '../errors';
import { increaseHold } from './credits';
import type { Db, TransactionClient } from './db';
import { resolveExecutableVersion } from './registry';
import {
  appendRunEvent,
  enqueueOutbox,
  failNode,
  isWorkflowFailing,
  type LockedRun,
  lockRun,
  transition,
} from './runs';

/**
 * 21 故障切换（REQ-002/003，D-04、D-06）。Worker（自动切换、生成确认请求、过期）与 API（确认、拒绝）共用。
 * 所有入口都由调用方持有 Run 行锁（API 入口在这里加锁），并以条件更新保证幂等。
 *
 * 切换 = 重新绑定而不是新建节点：
 * - 原调用解除与节点的关联（node_run_id → NULL，replaced_node_run_id 记录原节点），保留可查；
 * - 新建报价项修订与分配（原分配 → REPLACED），节点改指新分配、回到 READY 重新派发；
 * - 节点的冻结定义与输入不变（触发器），执行使用分配上的服务版本；结算按实际交付服务的价格（acceptance）。
 */

type Tx = TransactionClient;

/** 节点仍可切换的状态（未结束；调用已确定失败） */
const SWITCHABLE_NODE = ['READY', 'RUNNING', 'WAITING_EXTERNAL', 'WAITING_CONFIRMATION'];
/** Run 仍在执行（未请求取消、未转结果不明、未结束） */
const ACTIVE_RUN = ['QUEUED', 'RUNNING', 'RETRY_WAIT'];

export interface SwitchCandidate {
  agentId: string;
  agentVersionId: string;
  priceVersionId: string;
  serviceCredits: number;
  capabilityId: string;
  score?: number | null;
  reasons?: unknown;
}

interface NodeRef {
  id: string;
  nodeKey: string;
}

interface Failure {
  errorCode: string;
  message: string;
}

const now = () => new Date();

function nameOf(snapshot: unknown, fallback: string): string {
  const n = (snapshot as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n ? n : fallback;
}

/** 新服务的数据政策是否比原服务更宽松（未知声明视为更宽松）。 */
export function policyWider(from: string, to: string): boolean {
  const a = DATA_SCOPE_ORDER.indexOf(from as never);
  const b = DATA_SCOPE_ORDER.indexOf(to as never);
  return b < 0 || a < 0 || b > a;
}

/** 展示用的服务信息（名称、服务方、版本、价格、数据政策）。 */
export async function agentViewOf(
  db: Db,
  agentVersionId: string,
  serviceCredits: number,
): Promise<SwitchAgentView> {
  const v = await db.agentVersion.findUniqueOrThrow({
    where: { id: agentVersionId },
    include: { agent: { include: { developer: { include: { developerProfile: true } } } } },
  });
  return {
    agentId: v.agentId,
    agentName: nameOf(v.snapshot, v.agent.name),
    developerName: v.agent.developer.developerProfile?.displayName ?? '服务方',
    version: v.version,
    serviceCredits,
    dataPolicy: v.dataPolicy,
  };
}

/**
 * 切换后需要再冻结的积分：本 Run 全部节点按当前价格（本节点换成新服务价格）交付时的结算额（含按报价费率重算的平台费）
 * 超出现有冻结的部分；不超出为 0（下单预算有余量时不需要补冻结）。
 */
export async function extraHoldFor(
  db: Db,
  run: { id: string; holdId: string },
  nodeRunId: string,
  newServiceCredits: number,
): Promise<number> {
  // 事务内顺序查询（同一事务连接上不并发）
  const nodes = await db.nodeRun.findMany({
    where: { runId: run.id },
    select: { id: true, assignment: { select: { quoteItem: { select: { serviceCredits: true } } } } },
  });
  const meta = await db.run.findUniqueOrThrow({
    where: { id: run.id },
    select: { quote: { select: { feeRuleVersion: true } } },
  });
  const hold = await db.creditHold.findUniqueOrThrow({
    where: { id: run.holdId },
    select: { amount: true },
  });
  const service = nodes.reduce(
    (s, n) => s + (n.id === nodeRunId ? newServiceCredits : n.assignment.quoteItem.serviceCredits),
    0,
  );
  const rule = await db.platformFeeRule.findUnique({
    where: { version: meta.quote.feeRuleVersion },
  });
  if (!rule) throw new CreditsError('PRICE_NOT_CONFIGURED', '报价使用的平台费规则不存在');
  return Math.max(0, service + platformFeeOf(service, rule) - hold.amount);
}

/**
 * 候选当前是否被熔断挡住（OPEN，或 HALF_OPEN 且探测资格已被其他调用占用）。切换前在 Run 行锁内对选定的候选复核
 * （匹配在事务外进行，期间候选可能已熔断，CR21 M-01）。
 */
export async function candidateBlocked(db: Db, agentId: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ blocked: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM agent_breakers WHERE agent_id = ${agentId}::uuid
      AND (state = 'OPEN' OR (state = 'HALF_OPEN' AND probe_invocation_id IS NOT NULL))) AS blocked`;
  return rows[0]?.blocked === true;
}

/** 本节点在数据外发确认中的接收方（模板任务按节点，单服务任务按服务）。 */
function recipientOf(
  recipients: DataRecipient[],
  node: NodeRef,
  agentId: string,
  template: boolean,
): DataRecipient | undefined {
  const same = (r: DataRecipient) => r.agentId.toLowerCase() === agentId.toLowerCase();
  return template
    ? recipients.find((r) => r.nodeId === node.nodeKey && same(r))
    : recipients.find(same);
}

async function loadNode(tx: Db, nodeRunId: string) {
  return tx.nodeRun.findUnique({
    where: { id: nodeRunId },
    select: {
      id: true,
      nodeKey: true,
      status: true,
      switchCount: true,
      definition: true,
      assignment: {
        select: {
          id: true,
          subtaskId: true,
          attempt: true,
          agentId: true,
          agentVersionId: true,
          quoteItem: { select: { id: true, quoteId: true, subtaskKey: true, serviceCredits: true } },
        },
      },
    },
  });
}

/**
 * 执行切换（自动切换、或用户确认后）：调用方持有 Run 行锁。返回是否生效（节点已结束、已达切换上限、
 * 或原调用不再是本节点的失败调用时不动，返回 false）。
 */
export async function applySwitch(
  tx: Tx,
  run: LockedRun,
  input: {
    node: NodeRef;
    /** 要解除关联的原调用（已确定失败）；节点没有调用记录时为 null */
    invocationId: string | null;
    candidate: SwitchCandidate;
    failure: Failure;
    cause: 'AUTO' | 'CONFIRMED';
  },
): Promise<boolean> {
  const node = await loadNode(tx, input.node.id);
  if (!node || !SWITCHABLE_NODE.includes(node.status)) return false;
  if (node.switchCount >= FAILOVER_LIMITS.maxSwitchesPerNode) return false;
  const c = input.candidate;
  if (input.invocationId) {
    const { count } = await tx.agentInvocation.updateMany({
      where: { id: input.invocationId, nodeRunId: node.id, status: 'FAILED' },
      data: { nodeRunId: null, replacedNodeRunId: node.id },
    });
    if (count !== 1) return false;
  } else if ((await tx.agentInvocation.count({ where: { nodeRunId: node.id } })) > 0) return false;

  const old = node.assignment;
  const last = await tx.quoteItem.aggregate({
    where: { quoteId: old.quoteItem.quoteId, subtaskKey: old.quoteItem.subtaskKey },
    _max: { revision: true },
  });
  const item = await tx.quoteItem.create({
    data: {
      quoteId: old.quoteItem.quoteId,
      subtaskKey: old.quoteItem.subtaskKey,
      capabilityId: c.capabilityId,
      agentId: c.agentId,
      agentVersionId: c.agentVersionId,
      priceVersionId: c.priceVersionId,
      serviceCredits: c.serviceCredits,
      score: c.score ?? null,
      reasons: (c.reasons ?? []) as Prisma.InputJsonValue,
      revision: (last._max.revision ?? 0) + 1,
    },
  });
  await transition(tx, 'assignment', old.id, 'REPLACED');
  const assignment = await tx.taskAssignment.create({
    data: {
      subtaskId: old.subtaskId,
      runId: run.id,
      quoteItemId: item.id,
      agentId: c.agentId,
      agentVersionId: c.agentVersionId,
      score: c.score ?? null,
      reasons: (c.reasons ?? []) as Prisma.InputJsonValue,
      status: 'ACCEPTED',
      acceptedAt: now(),
      attempt: old.attempt + 1,
    },
  });
  await tx.nodeRun.update({
    where: { id: node.id },
    data: {
      assignmentId: assignment.id,
      switchCount: { increment: 1 },
      errorCode: null,
      errorMessage: null,
      readyAt: now(),
    },
  });
  if (node.status !== 'READY') {
    const ok = await transition(tx, 'nodeRun', node.id, 'READY');
    if (!ok) throw new Error('节点状态已变化，切换未完成');
  }

  // 数据外发确认：新服务收到与原服务相同的字段与附件（自动切换须下单时允许；确认切换即用户本次确认）
  const consent = await tx.dataConsent.findUnique({ where: { runId: run.id } });
  const view = await agentViewOf(tx, c.agentVersionId, c.serviceCredits);
  if (consent) {
    const recipients = consent.recipients as unknown as DataRecipient[];
    const template = !!run.workflowVersionId;
    if (!recipientOf(recipients, input.node, c.agentId, template)) {
      const base = recipientOf(recipients, input.node, old.agentId, template);
      recipients.push({
        ...(base ?? { fields: [], attachments: [] }),
        agentId: c.agentId,
        agentName: view.agentName,
        developerName: view.developerName,
        dataPolicy: view.dataPolicy as DataRecipient['dataPolicy'],
      });
      await tx.dataConsent.update({
        where: { id: consent.id },
        data: { recipients: recipients as unknown as Prisma.InputJsonValue },
      });
    }
  }

  await appendRunEvent(tx, run.id, 'node.switched', {
    nodeId: input.node.nodeKey,
    fromAgentId: old.agentId,
    toAgentId: c.agentId,
    agentName: view.agentName,
    credits: c.serviceCredits,
    errorCode: input.failure.errorCode,
    message: (input.cause === 'AUTO'
      ? `原服务失败（${input.failure.message}），已自动切换到 ${view.agentName}`
      : `已按确认切换到 ${view.agentName}`
    ).slice(0, 500),
  });
  await enqueueOutbox(
    tx,
    'agent-dispatch',
    { kind: 'dispatch', nodeRunId: node.id },
    `dispatch:${node.id}:sw${node.switchCount + 1}`,
  );
  return true;
}

/**
 * 生成切换确认请求（候选超出用户已确认的范围）：节点转为 WAITING_CONFIRMATION，原调用保持关联，确认前不调用新服务。
 * 调用方持有 Run 行锁。返回请求 ID；节点已不能切换时返回 null。
 */
export async function createSwitchRequest(
  tx: Tx,
  run: LockedRun,
  input: { node: NodeRef; candidate: SwitchCandidate; failure: Failure; reasons: SwitchReason[] },
): Promise<string | null> {
  const node = await loadNode(tx, input.node.id);
  if (!node || !SWITCHABLE_NODE.includes(node.status) || node.status === 'WAITING_CONFIRMATION')
    return null;
  if (node.switchCount >= FAILOVER_LIMITS.maxSwitchesPerNode) return null;
  const c = input.candidate;
  if (!(await transition(tx, 'nodeRun', node.id, 'WAITING_CONFIRMATION'))) return null;
  const from = await agentViewOf(
    tx,
    node.assignment.agentVersionId,
    node.assignment.quoteItem.serviceCredits,
  );
  const to = await agentViewOf(tx, c.agentVersionId, c.serviceCredits);
  const consent = await tx.dataConsent.findUnique({
    where: { runId: run.id },
    select: { recipients: true },
  });
  const extra = await extraHoldFor(tx, run, node.id, c.serviceCredits);
  const base = consent
    ? recipientOf(
        consent.recipients as unknown as DataRecipient[],
        input.node,
        node.assignment.agentId,
        !!run.workflowVersionId,
      )
    : undefined;
  const ttl = Date.now() + FAILOVER_LIMITS.requestTtlMs;
  const expiresAt = new Date(
    run.deadlineAt ? Math.min(ttl, run.deadlineAt.getTime()) : ttl,
  );
  const label = ((node.definition ?? {}) as { label?: string | null }).label ?? null;
  const req = await tx.switchRequest.create({
    data: {
      runId: run.id,
      nodeRunId: node.id,
      reasons: input.reasons,
      failureCode: input.failure.errorCode,
      failureMessage: input.failure.message.slice(0, 500),
      fromAgentId: node.assignment.agentId,
      fromAgentVersionId: node.assignment.agentVersionId,
      fromQuoteItemId: node.assignment.quoteItem.id,
      toAgentId: c.agentId,
      toAgentVersionId: c.agentVersionId,
      toPriceVersionId: c.priceVersionId,
      toServiceCredits: c.serviceCredits,
      capabilityId: c.capabilityId,
      view: {
        nodeLabel: label,
        from,
        to,
        extraHoldCredits: extra,
        fields: base?.fields ?? [],
        attachments: base?.attachments ?? [],
        score: c.score ?? null,
        reasons: c.reasons ?? [],
      } as unknown as Prisma.InputJsonValue,
      expiresAt,
    },
  });
  await appendRunEvent(tx, run.id, 'node.switch_requested', {
    nodeId: input.node.nodeKey,
    switchRequestId: req.id,
    fromAgentId: from.agentId,
    toAgentId: to.agentId,
    agentName: to.agentName,
    credits: extra,
    errorCode: input.failure.errorCode,
    message: input.failure.message.slice(0, 500),
  });
  return req.id;
}

type RequestRow = Prisma.SwitchRequestGetPayload<{ include: { nodeRun: { select: { nodeKey: true } } } }>;

interface StoredView {
  nodeLabel: string | null;
  from: SwitchAgentView;
  to: SwitchAgentView;
  extraHoldCredits: number;
  fields: string[];
  attachments: { id: string; filename: string }[];
}

/**
 * extraHoldOverride：待确认请求按当前价格与冻结实时计算的需补冻结额（其他节点切换、补冻结后会变化）；
 * 不传时用请求生成时的快照（已处理的请求为确认时实际补冻结额）。
 */
export function toSwitchRequestView(r: RequestRow, extraHoldOverride?: number): SwitchRequestView {
  const v = r.view as unknown as StoredView;
  return {
    id: r.id,
    runId: r.runId,
    nodeId: r.nodeRun.nodeKey,
    nodeLabel: v.nodeLabel ?? null,
    status: r.status as SwitchRequestStatus,
    reasons: r.reasons as SwitchReason[],
    failure: { errorCode: r.failureCode, message: r.failureMessage },
    from: v.from,
    to: v.to,
    priceDelta: v.to.serviceCredits - v.from.serviceCredits,
    extraHoldCredits: extraHoldOverride ?? v.extraHoldCredits,
    fields: v.fields ?? [],
    attachments: v.attachments ?? [],
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    resolvedAt: r.resolvedAt?.toISOString() ?? null,
  };
}

/**
 * 请求视图：待确认请求的需补冻结额按当前状态重新计算（CR21 S-03：同一 Run 多个节点同时等待确认时，
 * 先确认的一个会改变另一个的补冻结额；页面始终显示确认时会实际冻结的金额）。顺序查询（可在事务内调用）。
 */
export async function switchRequestViews(
  db: Db,
  run: { id: string; holdId: string },
  rows: RequestRow[],
): Promise<SwitchRequestView[]> {
  const out: SwitchRequestView[] = [];
  for (const r of rows)
    out.push(
      toSwitchRequestView(
        r,
        r.status === 'PENDING'
          ? await extraHoldFor(db, run, r.nodeRunId, r.toServiceCredits)
          : undefined,
      ),
    );
  return out;
}

export async function listSwitchRequests(db: Db, runId: string): Promise<SwitchRequestView[]> {
  const run = await db.run.findUniqueOrThrow({
    where: { id: runId },
    select: { id: true, holdId: true },
  });
  const rows = await db.switchRequest.findMany({
    where: { runId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { nodeRun: { select: { nodeKey: true } } },
  });
  return switchRequestViews(db, run, rows);
}

/** 结束待确认请求并让节点按原失败处理（拒绝、过期共用）。调用方持有 Run 行锁。 */
async function closeAsFailed(
  tx: Tx,
  run: LockedRun,
  req: { id: string; nodeRunId: string; failureCode: string; failureMessage: string },
  nodeKey: string,
  status: 'REJECTED' | 'EXPIRED',
  userId: string | null,
): Promise<boolean> {
  const { count } = await tx.switchRequest.updateMany({
    where: { id: req.id, status: 'PENDING' },
    data: { status, resolvedAt: now(), resolvedById: userId },
  });
  if (count !== 1) return false;
  await appendRunEvent(tx, run.id, 'node.switch_resolved', {
    nodeId: nodeKey,
    switchRequestId: req.id,
    status,
  });
  const node = await tx.nodeRun.findUnique({ where: { id: req.nodeRunId }, select: { status: true } });
  if (node?.status === 'WAITING_CONFIRMATION')
    await failNode(
      tx,
      run,
      { id: req.nodeRunId, nodeKey },
      { errorCode: req.failureCode, message: req.failureMessage },
    );
  return true;
}

/**
 * 用户确认或拒绝切换（REQ-003，幂等）：
 * - 已按同一动作处理过：返回当前结果；已按其他动作处理、已过期或已作废：INVALID_STATE；
 * - 确认：复核新服务版本与价格仍有效（否则 CONFLICT），计算需补冻结额（与页面所见不一致 CONFLICT），
 *   可用积分不足抛 INSUFFICIENT_CREDITS；补冻结后执行切换，节点重新派发；
 * - 拒绝：节点按原失败处理（单服务任务失败并释放冻结；模板任务交给编排器）。
 */
export async function resolveSwitchRequest(
  db: { $transaction: <T>(fn: (tx: Tx) => Promise<T>, o?: object) => Promise<T> },
  input: {
    requestId: string;
    userId: string;
    action: 'confirm' | 'reject';
    expectedExtraHoldCredits?: number;
  },
): Promise<{ view: SwitchRequestView; runId: string }> {
  return db.$transaction(
    async (tx) => {
      const found = await tx.switchRequest.findUnique({
        where: { id: input.requestId },
        select: { runId: true, run: { select: { job: { select: { ownerId: true } } } } },
      });
      if (!found || found.run.job.ownerId !== input.userId)
        throw new AcceptanceError('NOT_FOUND', '切换请求不存在');
      const run = await lockRun(tx, found.runId);
      if (!run) throw new AcceptanceError('NOT_FOUND', '切换请求不存在');
      const req = await tx.switchRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        include: { nodeRun: { select: { nodeKey: true, status: true } } },
      });
      const done = input.action === 'confirm' ? 'CONFIRMED' : 'REJECTED';
      if (req.status === done) return { view: toSwitchRequestView(req), runId: run.id };
      if (req.status !== 'PENDING')
        throw new AcceptanceError(
          'INVALID_STATE',
          `切换请求${req.status === 'EXPIRED' ? '已过期' : '已处理'}`,
        );
      if (req.expiresAt.getTime() <= Date.now())
        throw new AcceptanceError('INVALID_STATE', '切换请求已过期');
      if (!ACTIVE_RUN.includes(run.status) || isWorkflowFailing(run))
        throw new AcceptanceError('INVALID_STATE', '任务当前状态不能切换服务');
      if (req.nodeRun.status !== 'WAITING_CONFIRMATION')
        throw new AcceptanceError('INVALID_STATE', '节点当前状态不能切换服务');
      const nodeKey = req.nodeRun.nodeKey;

      if (input.action === 'reject') {
        await closeAsFailed(tx, run, req, nodeKey, 'REJECTED', input.userId);
      } else {
        const version = await tx.agentVersion.findUniqueOrThrow({
          where: { id: req.toAgentVersionId },
          select: { version: true },
        });
        const exec = await resolveExecutableVersion(tx, req.toAgentId, {
          version: version.version,
          viewerId: run.ownerId,
        });
        if (
          !exec.ok ||
          exec.value.version.id !== req.toAgentVersionId ||
          exec.value.version.priceVersionId !== req.toPriceVersionId
        )
          throw new AcceptanceError('CONFLICT', '新服务的版本或价格已变化，请拒绝后重新发起任务');
        // 补冻结与改绑之前复核熔断：新服务熔断中时请求保持待确认，不补冻结、不消耗切换次数（CR21 M-01）
        if (await candidateBlocked(tx, req.toAgentId))
          throw new AcceptanceError('CONFLICT', '新服务当前暂停接收调用（熔断中），请稍后再确认或选择不更换');
        const extra = await extraHoldFor(tx, run, req.nodeRunId, req.toServiceCredits);
        // 确认必须带上用户看到的需补冻结额（CR21 S-03）：不一致时 409，页面刷新后按最新金额重新确认
        if (input.expectedExtraHoldCredits !== extra)
          throw new AcceptanceError('CONFLICT', `需补冻结的积分已变为 ${extra}，请刷新后重新确认`);
        if (extra > 0) {
          const { hold } = await increaseHold(tx, run.holdId, extra, `switch:${req.id}`);
          await appendRunEvent(tx, run.id, 'credit.updated', {
            status: hold.status,
            credits: hold.amount,
          });
        }
        const inv = await tx.agentInvocation.findUnique({
          where: { nodeRunId: req.nodeRunId },
          select: { id: true },
        });
        const ok = await applySwitch(tx, run, {
          node: { id: req.nodeRunId, nodeKey },
          invocationId: inv?.id ?? null,
          candidate: {
            agentId: req.toAgentId,
            agentVersionId: req.toAgentVersionId,
            priceVersionId: req.toPriceVersionId,
            serviceCredits: req.toServiceCredits,
            capabilityId: req.capabilityId,
            score: (req.view as { score?: number | null }).score ?? null,
            reasons: (req.view as { reasons?: unknown }).reasons ?? [],
          },
          failure: { errorCode: req.failureCode, message: req.failureMessage },
          cause: 'CONFIRMED',
        });
        if (!ok) throw new AcceptanceError('INVALID_STATE', '节点当前状态不能切换服务');
        // 已处理请求的视图记录确认时实际补冻结额（生成时的估算仅作参考）
        await tx.switchRequest.update({
          where: { id: req.id },
          data: {
            status: 'CONFIRMED',
            resolvedAt: now(),
            resolvedById: input.userId,
            view: {
              ...(req.view as Record<string, unknown>),
              extraHoldCredits: extra,
            } as Prisma.InputJsonValue,
          },
        });
        await appendRunEvent(tx, run.id, 'node.switch_resolved', {
          nodeId: nodeKey,
          switchRequestId: req.id,
          status: 'CONFIRMED',
        });
      }
      const after = await tx.switchRequest.findUniqueOrThrow({
        where: { id: req.id },
        include: { nodeRun: { select: { nodeKey: true } } },
      });
      return { view: toSwitchRequestView(after), runId: run.id };
    },
    { maxWait: 5_000, timeout: 20_000 },
  );
}

/** 过期的待确认请求（恢复器调用）：按原失败处理。返回是否生效。 */
export async function expireSwitchRequest(
  db: { $transaction: <T>(fn: (tx: Tx) => Promise<T>, o?: object) => Promise<T> },
  requestId: string,
): Promise<string | null> {
  return db.$transaction(async (tx) => {
    const found = await tx.switchRequest.findUnique({
      where: { id: requestId },
      select: { runId: true },
    });
    if (!found) return null;
    const run = await lockRun(tx, found.runId);
    if (!run) return null;
    const req = await tx.switchRequest.findUniqueOrThrow({
      where: { id: requestId },
      include: { nodeRun: { select: { nodeKey: true } } },
    });
    if (req.status !== 'PENDING' || req.expiresAt.getTime() > Date.now()) return null;
    return (await closeAsFailed(tx, run, req, req.nodeRun.nodeKey, 'EXPIRED', null))
      ? run.id
      : null;
  });
}
