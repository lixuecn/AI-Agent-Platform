import { isIdempotent } from '@agent-studio/agent-gateway';
import { JOB_LIMITS } from '@agent-studio/contracts';
import { failover, reconciliations, runs, webhooks } from '@agent-studio/database';
import {
  dueBreakerProbes,
  evaluateBreaker,
  expireStaleLeases,
  halfOpenWithProbe,
  LeaseError,
  probeBreaker,
  releaseReconciledLease,
} from '@agent-studio/service-governance';
import type { ExecDeps } from './deps.js';
import { targetOf } from './deps.js';
import { markUncertain, safeExpiryOf, UNKNOWN_HOLD_GRACE_MS } from './finalize.js';
import { recoverRemoteCancels, recoverWebhooks } from './webhook.js';

export const RECOVERY_TICK_MS = 15_000;
/** 排期已到却超过这么久没有处理，视为队列任务丢失 */
const LOST_AFTER_MS = 60_000;

export interface RecoveryReport {
  replayed: number;
  uncertain: number;
  released: number;
  redispatched: number;
  repolled: number;
  /** 14：补投丢失的产物入库 */
  reingested: number;
  /** 15：补投丢失的工作流推进（含超时检查） */
  advanced: number;
  /** 18：补投长时间未处理的核对查询 */
  reconciles: number;
  /** 09 长任务支持：补投丢失的接口测试端到端查询 */
  retests: number;
  /** 20：补投长时间未处理的回调事件与流式片段刷写 */
  webhooks: number;
  /** 21：补投丢失的故障切换、过期的切换确认请求、熔断冷却到期的健康探测 */
  failovers: number;
  expiredSwitches: number;
  breakerProbes: number;
  cancelled: number;
  expiredQuotes: number;
  orphans: number;
  /** 本轮写入了事件的 Run（提交后发布通知，DES-008） */
  runIds: string[];
}

/**
 * 恢复与核对（13 DES-007，REQ-010）。每 15 秒：
 * 1. 过期租约转为待核对，再按调用状态核对：发出后无结果（Worker 中断）→ 支持幂等且未用尽次数时同键重放，
 *    否则结果不明；已终态 → 释放占用；尚未发出 → 释放并重新派发。
 * 2. 补投丢失的派发与轮询任务（排期已到但长时间未处理）、接口测试端到端查询（09），以及长时间未处理完的产物入库（14）。
 * 3. 已请求取消且没有在途调用的 Run 以取消收尾。
 * 4. 清理：过期报价标记、过期幂等记录、24 小时未关联任务的附件。
 */
export async function recoverOnce(deps: ExecDeps, now = Date.now()): Promise<RecoveryReport> {
  const { db } = deps;
  const report: RecoveryReport = {
    replayed: 0,
    uncertain: 0,
    released: 0,
    redispatched: 0,
    repolled: 0,
    reingested: 0,
    advanced: 0,
    reconciles: 0,
    retests: 0,
    webhooks: 0,
    failovers: 0,
    expiredSwitches: 0,
    breakerProbes: 0,
    cancelled: 0,
    expiredQuotes: 0,
    orphans: 0,
    runIds: [],
  };

  // 1. 过期租约核对
  await expireStaleLeases(db);
  // 未到安全过期的结果不明占用在查询里排除，按过期时间稳定排序：积压的待核对记录不会挤掉可处理的（N-08 饥饿）
  const pending = await db.$queryRaw<{ invocationId: string; fencingToken: bigint }[]>`
    SELECT l.invocation_id AS "invocationId", l.fencing_token AS "fencingToken"
    FROM service_leases l
    LEFT JOIN agent_invocations i ON i.id::text = l.invocation_id
    WHERE l.status = 'EXPIRED_PENDING_RECONCILE'
      -- 无关联调用的占用（i.id IS NULL）必须显式保留，否则 NOT(NULL) 会把它永久漏掉（CR 第 4 轮 R4-02）
      AND (
        i.id IS NULL
        -- 结果不明、或人工判定失败（服务方可能仍在执行，CR S-03）：安全过期之前不释放
        OR NOT (i.status = 'UNKNOWN'
                OR (i.status = 'FAILED' AND COALESCE(i.error_code, '') = ${reconciliations.RECONCILED_FAILED}))
        OR GREATEST(i.deadline, COALESCE(i.remote_end_at, i.deadline))
          + ${UNKNOWN_HOLD_GRACE_MS} * interval '1 millisecond' <= ${new Date(now)}
      )
    ORDER BY l.expires_at, l.invocation_id
    LIMIT 200`;
  for (const lease of pending) {
    // 治理层的 invocationId 是普通字符串：不是 UUID 的不可能关联调用，按无关联处理（R4-02）
    const inv = !UUID_RE.test(lease.invocationId)
      ? null
      : await db.agentInvocation.findUnique({
          where: { id: lease.invocationId },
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
    const token = lease.fencingToken;
    const beforeSafeExpiry = !!inv && safeExpiryOf(inv) > now;
    // 结果不明：远端可能仍在执行，安全过期之前继续占用（I-03；不要求 token 一致，N-02）
    if (inv && reconciliations.mayStillExecute(inv) && beforeSafeExpiry) continue;
    // 可能已执行、等待重试：接管后发出前 Worker 中断时，占用已换新 token 而调用记录还是旧的。
    // 安全过期前不释放，把调用记录的 token 对齐到占用，交回派发接管（N-02）
    if (inv?.status === 'RETRY_WAIT' && inv.mayHaveExecuted && beforeSafeExpiry) {
      if (await alignRetryToken(db, inv, token))
        // 同一对齐只补投一次（稳定去重键），积压时不会每轮重复投递（R4-05）
        await runs.enqueueOutbox(
          db,
          'agent-dispatch',
          { kind: 'dispatch', nodeRunId: inv.nodeRunId },
          `dispatch:${inv.nodeRunId}:align:i${inv.id}:a${inv.attemptCount}:t${token}`,
        );
      continue;
    }
    if (
      !inv ||
      inv.leaseFence !== token ||
      !['SENT', 'ACCEPTED', 'PREPARED', 'RETRY_WAIT'].includes(inv.status)
    ) {
      if (await releaseCounted(deps, lease.invocationId, token)) report.released += 1;
      continue;
    }
    // 21：只有终态调用会被故障切换取代（脱离节点，数据库约束保证），这里的调用一定挂在节点上
    const node = inv.nodeRun!;
    const ref = { id: inv.id, nodeRunId: node.id, nodeKey: node.nodeKey, leaseFence: token };
    if (inv.status === 'PREPARED' || inv.status === 'RETRY_WAIT') {
      const released = await releaseCounted(deps, inv.id, token);
      await runs.enqueueOutbox(
        db,
        'agent-dispatch',
        { kind: 'dispatch', nodeRunId: node.id },
        `dispatch:${node.id}:rec:${now}`,
      );
      if (released) report.released += 1;
      continue;
    }
    const target = targetOf(node.assignment.agentVersion, node.assignment.subtask.capabilityId);
    const replay =
      inv.status === 'SENT' &&
      isIdempotent(target) &&
      inv.attemptCount < JOB_LIMITS.maxAttempts &&
      inv.deadline.getTime() > now;
    await db.$transaction(async (tx) => {
      const run = await runs.lockRun(tx, node.runId);
      if (!run) return;
      // 模板任务失败中或已过总期限：不再重放（不发起新调用），按无法安全重放转为结果不明（CR B-01、B-03）
      if (replay && run.status === 'RUNNING' && !runs.isWorkflowFailing(run, now)) {
        const ok = await runs.transition(
          tx,
          'invocation',
          inv.id,
          'RETRY_WAIT',
          {
            nextRetryAt: new Date(now),
            // 中断前请求可能已被执行：之后的失败不能按"确定未执行"释放冻结
            mayHaveExecuted: true,
            errorCode: 'WORKER_LOST',
            errorMessage: '执行中断，按同一幂等键重放核对',
          },
          { status: 'SENT', leaseFence: token },
        );
        if (!ok) return;
        // 中断前的请求可能仍在远端执行：不释放占用，重放时由派发原子接管（N-02）
        // 模板任务的 Run 状态保持 RUNNING，由节点状态表达（15 DES-004）
        if (!runs.isWorkflowRun(run)) await runs.transition(tx, 'run', run.id, 'RETRY_WAIT');
        await runs.appendRunEvent(tx, run.id, 'invocation.retrying', {
          nodeId: node.nodeKey,
          attemptNo: inv.attemptCount,
          errorCode: 'WORKER_LOST',
          message: '执行中断，按同一幂等键重放核对',
        });
        await runs.enqueueOutbox(
          tx,
          'agent-dispatch',
          { kind: 'dispatch', nodeRunId: node.id },
          `dispatch:${node.id}:r:i${inv.id}:a${inv.attemptCount}`,
        );
        report.replayed += 1;
        report.runIds.push(run.id);
        return;
      }
      const marked = await markUncertain(
        tx,
        run,
        ref,
        {
          class: 'UNKNOWN',
          code: inv.status === 'ACCEPTED' ? 'AGENT_TIMEOUT' : 'AGENT_NETWORK_ERROR',
          message:
            inv.status === 'ACCEPTED'
              ? '超过执行期限仍未完成，结果待核对'
              : '调用发出后执行中断且无法安全重放，结果待核对',
        },
        { status: inv.status, leaseFence: token },
      );
      if (!marked) return;
      report.uncertain += 1;
      report.runIds.push(run.id);
    });
  }

  // 2. 补投丢失的派发：READY 节点或到期的重试，最近没有派发记录
  const lostBefore = new Date(now - LOST_AFTER_MS);
  const candidates = await db.nodeRun.findMany({
    where: {
      status: { in: ['READY', 'RUNNING'] },
      run: { status: { in: ['QUEUED', 'RETRY_WAIT', 'RUNNING'] } },
      updatedAt: { lt: lostBefore },
      OR: [
        { invocation: null },
        { invocation: { status: 'PREPARED' } },
        { invocation: { status: 'RETRY_WAIT', nextRetryAt: { lt: lostBefore } } },
      ],
    },
    select: { id: true },
    take: 200,
  });
  for (const n of candidates) {
    const recent = await db.outboxEvent.count({
      where: {
        dedupKey: { startsWith: `dispatch:${n.id}` },
        OR: [{ status: 'PENDING' }, { createdAt: { gt: lostBefore } }],
      },
    });
    if (recent > 0) continue;
    await runs.enqueueOutbox(
      db,
      'agent-dispatch',
      { kind: 'dispatch', nodeRunId: n.id },
      `dispatch:${n.id}:rec:${now}`,
    );
    report.redispatched += 1;
  }

  // 补投丢失的轮询
  const waiting = await db.agentInvocation.findMany({
    where: { status: 'ACCEPTED', nextPollAt: { lt: lostBefore } },
    select: { id: true, pollCount: true },
    take: 200,
  });
  for (const w of waiting) {
    const pollNo = w.pollCount + 1;
    const recent = await db.outboxEvent.count({
      where: {
        dedupKey: { startsWith: `status:${w.id}:${pollNo}` },
        OR: [{ status: 'PENDING' }, { createdAt: { gt: lostBefore } }],
      },
    });
    if (recent > 0) continue;
    await runs.enqueueOutbox(
      db,
      'agent-status',
      { kind: 'status', invocationId: w.id, pollNo },
      `status:${w.id}:${pollNo}:rec:${now}`,
    );
    report.repolled += 1;
  }

  // 补投丢失的接口测试端到端查询（09 长任务支持）：排期已过且长时间未处理
  const testing = await db.agentTestRecord.findMany({
    where: { e2eStatus: 'PENDING', e2eNextPollAt: { lt: lostBefore } },
    select: { id: true, e2ePollCount: true },
    take: 200,
  });
  for (const t of testing) {
    const pollNo = t.e2ePollCount + 1;
    const recent = await db.outboxEvent.count({
      where: {
        dedupKey: { startsWith: `agent-test:${t.id}:${pollNo}` },
        OR: [{ status: 'PENDING' }, { createdAt: { gt: lostBefore } }],
      },
    });
    if (recent > 0) continue;
    await runs.enqueueOutbox(
      db,
      'agent-test-status',
      { kind: 'agent-test', recordId: t.id, pollNo },
      `agent-test:${t.id}:${pollNo}:rec:${now}`,
    );
    report.retests += 1;
  }

  // 补投长时间未处理的回调事件与流式片段（20）；销毁宽限期已过的旧回调密钥
  report.webhooks = await recoverWebhooks(db, now, LOST_AFTER_MS);
  report.webhooks += await recoverRemoteCancels(db, now);

  await webhooks.destroyExpiredWebhookSecrets(db, new Date(now));

  // 21：故障切换与熔断
  await recoverFailover(deps, report, now, lostBefore);

  // 补投丢失的产物入库（14）：调用已成功、节点仍在处理中，且
  // - 有待处理产物长时间没有进展、当前无人领取（处理者中断或任务丢失），或
  // - 已没有待处理产物但节点未推进（兜底：入库后收尾未完成，CR B-01）；最近有入库任务时不补投
  const ingesting = await db.nodeRun.findMany({
    where: {
      status: { in: ['RUNNING', 'WAITING_EXTERNAL'] },
      invocation: { status: 'SUCCEEDED' },
      OR: [
        {
          artifactRows: {
            some: {
              scanStatus: 'PENDING',
              updatedAt: { lt: lostBefore },
              OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date(now) } }],
            },
          },
        },
        {
          updatedAt: { lt: lostBefore },
          artifactRows: { some: {}, none: { scanStatus: 'PENDING' } },
        },
      ],
    },
    select: { id: true },
    take: 200,
  });
  for (const n of ingesting) {
    const recent = await db.outboxEvent.count({
      where: {
        dedupKey: { startsWith: `artifact:${n.id}` },
        OR: [{ status: 'PENDING' }, { createdAt: { gt: lostBefore } }],
      },
    });
    if (recent > 0) continue;
    await runs.enqueueOutbox(
      db,
      'artifact-ingest',
      { kind: 'artifact-ingest', nodeRunId: n.id },
      `artifact:${n.id}:rec:${now}`,
    );
    report.reingested += 1;
  }

  // 补投丢失的工作流推进（15）：模板 Run 长时间没有变化且没有可推进的节点（推进任务丢失），
  // 或已超过整体期限（由编排器以 WORKFLOW_TIMEOUT 中止）；最近有推进任务时不补投
  const stalled = await db.run.findMany({
    where: {
      workflowVersionId: { not: null },
      status: { in: ['QUEUED', 'RUNNING'] },
      OR: [
        // 已过期且尚未中止（中止后 errorCode 已写入，进行中的调用结束时由节点终态推进收尾）
        { deadlineAt: { lt: new Date(now) }, errorCode: null },
        {
          updatedAt: { lt: lostBefore },
          nodeRuns: {
            none: {
              status: { in: ['READY', 'RUNNING', 'WAITING_EXTERNAL', 'WAITING_CONFIRMATION'] },
            },
          },
        },
        // 失败中（标记已写入）但仍有待停止的节点：失败推进或停止推进丢失时补投，否则 Run 无法收尾（R2-B02）
        {
          errorCode: { not: null },
          nodeRuns: {
            some: {
              OR: [
                { status: { in: ['PENDING', 'READY'] } },
                {
                  status: 'RUNNING',
                  OR: [
                    { invocation: null },
                    { invocation: { status: { in: ['PREPARED', 'RETRY_WAIT'] } } },
                  ],
                },
              ],
            },
          },
        },
      ],
    },
    select: { id: true, deadlineAt: true },
    take: 100,
  });
  for (const r of stalled) {
    // 已过总期限：只认期限之后写入的推进任务（之前已执行完的推进不会做超时中止，CR B-03）。
    // 仍 PENDING 的推进尚未执行，投递后执行时会看到期限已过而中止，因此同样视为有效
    // 去重键带本轮时刻：同一 Run 可多次补投；编排器在行锁内复核状态，重复推进是幂等的
    const since =
      r.deadlineAt && r.deadlineAt.getTime() <= now
        ? new Date(Math.max(lostBefore.getTime(), r.deadlineAt.getTime()))
        : lostBefore;
    const recent = await db.outboxEvent.count({
      where: {
        dedupKey: { startsWith: `wf:${r.id}:` },
        OR: [{ status: 'PENDING' }, { createdAt: { gt: since } }],
      },
    });
    if (recent > 0) continue;
    await runs.enqueueAdvance(db, r.id, `rec:${now}`);
    report.advanced += 1;
  }

  // 2d. 18：判定成功的核对长时间仍 PENDING（队列任务重试用尽被移除、或投递丢失）→ 补投查询。
  // 处理器先认领再查询，重复投递幂等。
  // 正被认领查询（未到期）、最近 lostBefore 之后已有投递或仍有 PENDING 投递的不补；
  // 这些条件在取批之前于数据库内排除（第 2 轮 R2-A02：避免一批 100 条都有近期投递时后面的丢失任务一直排不到）
  const reconciling = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id::text AS id FROM invocation_reconciliations r
    WHERE r.status = 'PENDING' AND r.resolution = 'succeeded' AND r.created_at < ${lostBefore}
      AND (r.claimed_until IS NULL OR r.claimed_until <= clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM outbox_events o
        WHERE starts_with(o.dedup_key, 'reconcile:' || r.id::text)
          AND (o.status = 'PENDING' OR o.created_at > ${lostBefore}))
    ORDER BY r.created_at, r.id
    LIMIT 100`;
  for (const r of reconciling) {
    await runs.enqueueOutbox(
      db,
      'invocation-reconcile',
      { kind: 'reconcile', reconciliationId: r.id },
      `reconcile:${r.id}:rec:${now}`,
    );
    report.reconciles += 1;
  }

  // 3. 已请求取消、没有在途调用的 Run
  const cancelling = await db.run.findMany({
    where: {
      status: 'CANCEL_REQUESTED',
      nodeRuns: { none: { invocation: { status: { in: ['SENT', 'ACCEPTED'] } } } },
    },
    select: { id: true },
    take: 100,
  });
  for (const c of cancelling) {
    const done = await db.$transaction(async (tx) => {
      // 候选在事务外筛选：加锁后复核仍是取消中（N-01；cancelRun 内部也会重查）
      const run = await runs.lockRun(tx, c.id);
      return run?.status === 'CANCEL_REQUESTED' ? runs.cancelRun(tx, run) : null;
    });
    if (done) {
      if (done === 'UNKNOWN_OUTCOME') report.uncertain += 1;
      else report.cancelled += 1;
      report.runIds.push(c.id);
    }
  }

  // 4. 清理
  const expired = await db.quote.updateMany({
    where: { status: 'ACTIVE', expiresAt: { lt: new Date(now) } },
    data: { status: 'EXPIRED' },
  });
  report.expiredQuotes = expired.count;
  await db.idempotencyRecord.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
  report.orphans = await cleanupOrphanAttachments(deps, now);
  return report;
}

/**
 * 21 恢复：
 * - 调用已确定失败、节点仍未结束且长时间没有变化（切换任务丢失或重试用尽被移除）→ 补投切换任务（处理器锁内复核，幂等）；
 * - 过期的待确认切换请求 → 按原失败处理；
 * - 冷却到期的熔断 → 健康探测（成功半开、失败加倍冷却）；占着探测资格的半开熔断 → 补做评估（探测调用被取消时释放资格）。
 */
async function recoverFailover(
  deps: ExecDeps,
  report: RecoveryReport,
  now: number,
  lostBefore: Date,
): Promise<void> {
  const { db } = deps;
  const waiting = await db.nodeRun.findMany({
    where: {
      status: { in: ['READY', 'RUNNING', 'WAITING_EXTERNAL'] },
      updatedAt: { lt: lostBefore },
      invocation: { status: 'FAILED' },
    },
    select: { id: true, invocation: { select: { id: true } } },
    take: 100,
  });
  for (const n of waiting) {
    const invId = n.invocation!.id;
    const recent = await db.outboxEvent.count({
      where: {
        dedupKey: { startsWith: `failover:${invId}` },
        OR: [{ status: 'PENDING' }, { createdAt: { gt: lostBefore } }],
      },
    });
    if (recent > 0) continue;
    await runs.enqueueOutbox(
      db,
      'node-failover',
      { kind: 'failover', nodeRunId: n.id, invocationId: invId },
      `failover:${invId}:rec:${now}`,
    );
    report.failovers += 1;
  }

  const expired = await db.switchRequest.findMany({
    where: { status: 'PENDING', expiresAt: { lte: new Date(now) } },
    orderBy: { expiresAt: 'asc' },
    select: { id: true },
    take: 100,
  });
  for (const r of expired) {
    const runId = await failover.expireSwitchRequest(db, r.id);
    if (runId) {
      report.expiredSwitches += 1;
      report.runIds.push(runId);
    }
  }

  // 健康探测分批并发（每个探测有自己的超时与写回复核）：全部超时也不会把恢复器拖住几分钟（CR21 A-01）
  const due = await dueBreakerProbes(db);
  for (let i = 0; i < due.length; i += BREAKER_PROBE_CONCURRENCY) {
    const batch = due.slice(i, i + BREAKER_PROBE_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map((agentId) => probeBreaker({ db, client: deps.client }, agentId)),
    );
    settled.forEach((r, k) => {
      if (r.status === 'fulfilled') report.breakerProbes += 1;
      else
        deps.logger.warn(
          { err: (r.reason as Error)?.message, agentId: batch[k] },
          'breaker probe failed',
        );
    });
  }
  for (const agentId of await halfOpenWithProbe(db)) await evaluateBreaker(db, agentId);
}

const BREAKER_PROBE_CONCURRENCY = 10;

/** 24 小时未关联任务、且不在有效报价中的附件：删除记录与对象（REQ-003）。 */
export async function cleanupOrphanAttachments(deps: ExecDeps, now = Date.now()): Promise<number> {
  const rows = await deps.db.attachment.findMany({
    where: { jobId: null, createdAt: { lt: new Date(now - JOB_LIMITS.attachmentOrphanTtlMs) } },
    take: 100,
  });
  let n = 0;
  for (const r of rows) {
    const quoted = await deps.db.quote.count({
      where: { attachmentIds: { has: r.id }, status: 'ACTIVE', expiresAt: { gt: new Date(now) } },
    });
    if (quoted > 0) continue;
    const { count } = await deps.db.attachment.deleteMany({ where: { id: r.id, jobId: null } });
    if (count === 0) continue;
    await deps.storage.delete(r.storageKey).catch((e: Error) => {
      deps.logger.warn({ err: e.message }, 'attachment object cleanup failed');
    });
    n += 1;
  }
  return n;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 把等待重试调用记录上的 token 对齐到它仍保留的待核对占用（CR 第 4 轮 R4-01）。
 * 在同一事务内锁住占用行并条件更新：占用仍是批次读到的 token 且仍待核对、调用仍是读到的状态与尝试序号、
 * 且只把 token 往前推（fencing token 全局单调）。期间已被新一轮派发接管或推进的，什么都不做。
 */
export async function alignRetryToken(
  db: ExecDeps['db'],
  inv: { id: string; attemptCount: number; leaseFence: bigint | null },
  token: bigint,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const held = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM service_leases
      WHERE invocation_id = ${inv.id} AND fencing_token = ${token}
        AND status = 'EXPIRED_PENDING_RECONCILE'
      FOR UPDATE`;
    if (held.length === 0) return false;
    if (inv.leaseFence !== null && inv.leaseFence >= token) return false;
    const { count } = await tx.agentInvocation.updateMany({
      where: {
        id: inv.id,
        status: 'RETRY_WAIT',
        attemptCount: inv.attemptCount,
        leaseFence: inv.leaseFence,
      },
      data: { leaseFence: token },
    });
    return count === 1;
  });
}

/** 核对释放：只把过时 token（STALE_LEASE）当作正常竞争结果；其他错误抛出；成功才计数（R4-06）。 */
async function releaseCounted(deps: ExecDeps, invocationId: string, token: bigint) {
  try {
    await releaseReconciledLease(deps.db, invocationId, token);
    return true;
  } catch (e) {
    if (e instanceof LeaseError && e.code === 'STALE_LEASE') {
      deps.logger.info({ invocationId }, 'reconcile release skipped: lease moved on');
      return false;
    }
    throw e;
  }
}
