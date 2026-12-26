import { STREAM_DELTA_LIMITS } from '@agent-studio/contracts';
import { type Prisma, runs, type TransactionClient } from '@agent-studio/database';
import type { ExecDeps } from './deps.js';
import { REMOTE_CANCEL_MAX_ATTEMPTS } from './cancel.js';
import { markUncertain } from './finalize.js';
import { type PollResult, pollInvocation, type TerminalClaim } from './status.js';

/** 回调声明的终态 → 确认查询时比对用的结果类别 */
const CLAIM: Record<string, TerminalClaim | undefined> = {
  'invocation.succeeded': 'SUCCEEDED',
  'invocation.failed': 'FAILED',
  'invocation.cancelled': 'CANCELLED',
};

/** 立即确认查询认领序号与其他查询冲突时的重试次数（失败也无妨：声明已持久化，后续查询照样比对） */
const CLAIM_RETRIES = 3;

export type WebhookResult =
  | { result: 'skipped' }
  | { result: 'processed' | 'ignored' | 'conflict'; runId: string; poll?: PollResult };

const TERMINAL_RUN = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

async function mark(
  db: ExecDeps['db'] | TransactionClient,
  id: string,
  status: 'PROCESSED' | 'IGNORED' | 'CONFLICT',
  note: string,
  from: 'RECEIVED' | 'PROCESSED' = 'RECEIVED',
) {
  await db.webhookEvent.updateMany({
    where: { id, status: from },
    data: { status, note, processedAt: new Date() },
  });
}

type ClaimStep = 'skipped' | 'ignored' | 'conflict' | 'claimed';

/**
 * 处理一条回调 Inbox 事件（20 REQ-003、D-01、D-06）：
 * - 执行中事件：只记录（序号与时间保存在 Inbox 中）；
 * - 终态事件：在 Run 锁内原子认领 Inbox 事件（RECEIVED → PROCESSED，重复投递或恢复补投认领不到），
 *   并把声明持久化到调用上（claimed_outcome）。此后任何一次状态查询都与声明严格比较（见 pollInvocation），
 *   不一致 → 结果不明人工核对；查询仍在执行 → 继续退避，后续查询仍按声明比对。
 *   认领后立即以“下一序号”查询一次，已排好的延迟查询因认领不到序号而跳过。
 * - 同一调用的终态声明以首个为准：重复的相同声明只记观测；与首个声明不同 → 服务方自相矛盾，转人工核对。
 *   终态事件不按 seq 判定先后（终态只有一个，先后不改变结论）。
 * - 调用已终态或已结果不明：只作观测，不改变状态、不重复计费。
 */
export async function processWebhookEvent(
  deps: ExecDeps,
  webhookEventId: string,
): Promise<WebhookResult> {
  const { db } = deps;
  const ev = await db.webhookEvent.findUnique({ where: { id: webhookEventId } });
  if (!ev || ev.status !== 'RECEIVED' || ev.type === 'invocation.delta')
    return { result: 'skipped' };
  const node = await db.agentInvocation.findUnique({
    where: { id: ev.invocationId },
    select: { nodeRun: { select: { id: true, runId: true, nodeKey: true } } },
  });
  if (!node?.nodeRun) return { result: 'skipped' };
  const runId = node.nodeRun.runId;
  const claim = CLAIM[ev.type];
  if (!claim) {
    await mark(db, ev.id, 'PROCESSED', '服务方报告仍在执行');
    return { result: 'processed', runId };
  }

  const step: ClaimStep = await db.$transaction(async (tx) => {
    const r = await runs.lockRun(tx, runId);
    if (!r) return 'skipped';
    const taken = await tx.webhookEvent.updateMany({
      where: { id: ev.id, status: 'RECEIVED' },
      data: {
        status: 'PROCESSED',
        note: '已记录终态声明，等待状态查询确认',
        processedAt: new Date(),
      },
    });
    if (taken.count === 0) return 'skipped';
    const inv = await tx.agentInvocation.findUniqueOrThrow({
      where: { id: ev.invocationId },
      select: { status: true, claimedOutcome: true, leaseFence: true },
    });
    if (inv.status !== 'ACCEPTED') {
      await mark(tx, ev.id, 'IGNORED', `调用已是 ${inv.status}，回调仅记录为观测`, 'PROCESSED');
      return 'ignored';
    }
    if (inv.claimedOutcome === claim) {
      await mark(tx, ev.id, 'IGNORED', '重复的终态声明，仅记录为观测', 'PROCESSED');
      return 'ignored';
    }
    if (inv.claimedOutcome) {
      const message = `服务方先后声明 ${inv.claimedOutcome} 与 ${claim}，结果待核对`;
      deps.logger.warn(
        {
          alert: 'WEBHOOK_STATUS_CONFLICT',
          invocationId: ev.invocationId,
          claims: [inv.claimedOutcome, claim],
        },
        'webhook claims contradict each other',
      );
      const ref = {
        id: ev.invocationId,
        nodeRunId: node.nodeRun!.id,
        nodeKey: node.nodeRun!.nodeKey,
        leaseFence: inv.leaseFence,
      };
      const ok = await markUncertain(
        tx,
        r,
        ref,
        { class: 'UNKNOWN', code: 'WEBHOOK_CONFLICT', message },
        { status: 'ACCEPTED' },
      );
      await mark(
        tx,
        ev.id,
        ok ? 'CONFLICT' : 'IGNORED',
        ok ? '与先前的终态声明不一致，已转人工核对' : '调用已收口，回调仅记录为观测',
        'PROCESSED',
      );
      return ok ? 'conflict' : 'ignored';
    }
    await tx.agentInvocation.updateMany({
      where: { id: ev.invocationId, status: 'ACCEPTED', claimedOutcome: null },
      data: { claimedOutcome: claim, claimEventId: ev.id },
    });
    return 'claimed';
  });
  if (step === 'skipped') return { result: 'skipped' };
  if (step !== 'claimed') return { result: step, runId };

  for (let i = 0; i < CLAIM_RETRIES; i++) {
    const inv = await db.agentInvocation.findUniqueOrThrow({
      where: { id: ev.invocationId },
      select: { status: true, pollCount: true },
    });
    if (inv.status !== 'ACCEPTED') break;
    const poll = await pollInvocation(deps, ev.invocationId, inv.pollCount + 1);
    if (poll === 'skipped') continue;
    if (poll === 'conflict') {
      await mark(db, ev.id, 'CONFLICT', '状态查询结果与回调不一致，已转人工核对', 'PROCESSED');
      return { result: 'conflict', runId, poll };
    }
    if (poll === 'running') {
      await mark(
        db,
        ev.id,
        'CONFLICT',
        '状态查询显示仍在执行，继续按退避轮询；后续查询仍与该声明比对',
        'PROCESSED',
      );
      return { result: 'conflict', runId, poll };
    }
    await mark(db, ev.id, 'PROCESSED', `已立即查询确认（${poll}）`, 'PROCESSED');
    return { result: 'processed', runId, poll };
  }
  // 立即查询未认领到序号：其他查询正在推进，它们同样会与已持久化的声明比对
  return { result: 'processed', runId };
}

/** 按 UTF-8 字节切分文本，不切断字符。 */
export function splitUtf8(text: string, maxBytes: number): string[] {
  const out: string[] = [];
  let cur = '';
  let size = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (size + n > maxBytes && cur) {
      out.push(cur);
      cur = '';
      size = 0;
    }
    cur += ch;
    size += n;
  }
  if (cur) out.push(cur);
  return out;
}

/** 取不超过 maxBytes 字节的前缀（不切断字符）。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let size = 0;
  let out = '';
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (size + n > maxBytes) break;
    out += ch;
    size += n;
  }
  return out;
}

export type DeltaFlushResult =
  { result: 'skipped' } | { result: 'flushed' | 'ignored'; runId: string; events: number };

interface DeltaRow {
  id: string;
  seq: number;
  text: string;
}

/**
 * 刷写某次调用的流式片段（20 REQ-004、D-07）：在 Run 行锁内取出未刷写的片段，按序号排序合并，
 * 每个 message.delta 事件不超过 4 KB，单个 Run 累计不超过 256 KB；首次超出时写一条提示，之后的片段丢弃。
 * 序号不大于已写入最大序号的片段（迟到或重复）丢弃；调用已结束或 Run 已终态时片段只作观测。
 */
export async function flushDeltas(deps: ExecDeps, invocationId: string): Promise<DeltaFlushResult> {
  const { db } = deps;
  const inv = await db.agentInvocation.findUnique({
    where: { id: invocationId },
    select: { nodeRun: { select: { runId: true, nodeKey: true } } },
  });
  if (!inv?.nodeRun) return { result: 'skipped' };
  const { runId, nodeKey } = inv.nodeRun;
  return db.$transaction(async (tx) => {
    const run = await runs.lockRun(tx, runId);
    if (!run) return { result: 'skipped' } as const;
    const rows = await tx.$queryRaw<DeltaRow[]>`
      SELECT id, seq, payload->'delta'->>'text' AS text FROM webhook_events
      WHERE invocation_id = ${invocationId}::uuid AND status = 'RECEIVED'
        AND type = 'invocation.delta'
      ORDER BY seq, received_at
      FOR UPDATE`;
    if (rows.length === 0) return { result: 'skipped' } as const;
    const cur = await tx.agentInvocation.findUniqueOrThrow({
      where: { id: invocationId },
      select: { status: true, deltaSeq: true },
    });
    const { deltaBytes, deltaTruncated } = await tx.run.findUniqueOrThrow({
      where: { id: runId },
      select: { deltaBytes: true, deltaTruncated: true },
    });
    const ignore = async (ids: string[], note: string) => {
      if (ids.length === 0) return;
      await tx.webhookEvent.updateMany({
        where: { id: { in: ids }, status: 'RECEIVED' },
        data: { status: 'IGNORED', note, processedAt: new Date() },
      });
    };
    if (cur.status !== 'ACCEPTED' || TERMINAL_RUN.includes(run.status)) {
      await ignore(
        rows.map((r) => r.id),
        '调用已结束，片段仅记录为观测',
      );
      return { result: 'ignored', runId, events: 0 } as const;
    }
    let last = cur.deltaSeq ?? -1;
    const fresh: DeltaRow[] = [];
    const stale: string[] = [];
    for (const r of rows) {
      if (r.seq > last) {
        fresh.push(r);
        last = r.seq;
      } else stale.push(r.id);
    }
    await ignore(stale, '序号过期或重复');
    if (fresh.length === 0) return { result: 'ignored', runId, events: 0 } as const;

    const budget = STREAM_DELTA_LIMITS.maxRunBytes - deltaBytes;
    const freshIds = fresh.map((r) => r.id);
    await tx.agentInvocation.update({
      where: { id: invocationId },
      data: { deltaSeq: last },
    });
    // 已截断过：之后的片段全部丢弃（截断状态持久化，提示只写一次，CR M-01）
    if (deltaTruncated) {
      await ignore(freshIds, '超过单次运行的流式内容上限');
      return { result: 'ignored', runId, events: 0 } as const;
    }
    const all = fresh.map((r) => r.text).join('');
    const kept = truncateUtf8(all, Math.max(budget, 0));
    const used = Buffer.byteLength(kept, 'utf8');
    let events = 0;
    for (const text of splitUtf8(kept, STREAM_DELTA_LIMITS.maxEventBytes)) {
      await runs.appendRunEvent(tx, runId, 'message.delta', { nodeId: nodeKey, text });
      events += 1;
    }
    const truncated = used < Buffer.byteLength(all, 'utf8');
    await tx.run.update({
      where: { id: runId },
      data: { deltaBytes: { increment: used }, ...(truncated ? { deltaTruncated: true } : {}) },
    });
    if (truncated)
      await runs.appendRunEvent(tx, runId, 'message.delta_truncated', {
        nodeId: nodeKey,
        message: '流式内容超过上限，后续片段不再显示；最终结果以任务完成后的输出为准',
      });
    await tx.webhookEvent.updateMany({
      where: { id: { in: freshIds }, status: 'RECEIVED' },
      data: {
        status: 'PROCESSED',
        note: truncated ? '已合并写入（超出上限的部分已丢弃）' : '已合并写入',
        processedAt: new Date(),
      },
    });
    return { result: 'flushed', runId, events: events + (truncated ? 1 : 0) } as const;
  });
}

/** 恢复：补投长时间未处理的回调事件与未刷写的流式片段。返回补投条数。 */
export async function recoverWebhooks(
  db: ExecDeps['db'],
  now: number,
  lostAfterMs: number,
): Promise<number> {
  const before = new Date(now - lostAfterMs);
  const events = await db.webhookEvent.findMany({
    where: { status: 'RECEIVED', type: { not: 'invocation.delta' }, receivedAt: { lt: before } },
    select: { id: true },
    take: 200,
  });
  let n = 0;
  for (const e of events) {
    const recent = await db.outboxEvent.count({
      where: {
        dedupKey: { startsWith: `webhook:${e.id}` },
        OR: [{ status: 'PENDING' }, { createdAt: { gt: before } }],
      },
    });
    if (recent > 0) continue;
    await runs.enqueueOutbox(
      db,
      'agent-webhook',
      { kind: 'webhook', webhookEventId: e.id },
      `webhook:${e.id}:rec:${now}`,
    );
    n += 1;
  }
  const deltas = await db.$queryRaw<{ invocationId: string }[]>`
    SELECT DISTINCT invocation_id AS "invocationId" FROM webhook_events
    WHERE status = 'RECEIVED' AND type = 'invocation.delta' AND received_at < ${before}
    LIMIT 200`;
  for (const d of deltas) {
    await runs.enqueueOutbox(
      db,
      'agent-webhook',
      { kind: 'delta-flush', invocationId: d.invocationId } as Prisma.InputJsonObject,
      `delta:${d.invocationId}:rec:${now}`,
    );
    n += 1;
  }
  return n;
}

/** 远程取消任务多久没有结果视为丢失（单次发送超时 30 秒 + 最长重试间隔 15 秒，留足余量） */
export const REMOTE_CANCEL_LOST_AFTER_MS = 120_000;

/**
 * 恢复：远程取消任务投递失败（如 Redis 长时间不可用后 Outbox 标为 FAILED）、任务丢失或发送中断时补投（CR M-04）。
 * 条件：Run 仍在请求取消、调用仍在等待外部结果、版本注册了取消接口、该节点还没有 invocation.cancel_sent
 * （发送成功或重试耗尽都会写这一事件），最近一条取消 Outbox 已不在待投递状态且超过 2 分钟，
 * 最近一次认领（若有）也已超过 2 分钟。补投的尝试序号：
 * - 最近一条任务的序号尚未被认领（没发出去）→ 沿用该序号；
 * - 已被认领却没有结果（发送中断）→ 下一个序号，计入 3 次上限。
 * 发送前的条件认领保证同序号的原任务与补投任务只发送一次。
 */
export async function recoverRemoteCancels(db: ExecDeps['db'], now: number): Promise<number> {
  const before = new Date(now - REMOTE_CANCEL_LOST_AFTER_MS);
  const rows = await db.$queryRaw<{ id: string; attemptNo: number }[]>`
    SELECT id, "attemptNo" FROM (
      SELECT i.id,
        CASE WHEN last.attempt > i.cancel_attempt THEN last.attempt ELSE i.cancel_attempt + 1 END
          AS "attemptNo"
      FROM agent_invocations i
      JOIN node_runs n ON n.id = i.node_run_id
      JOIN runs r ON r.id = n.run_id
      JOIN agent_endpoints e ON e.agent_version_id = i.agent_version_id
      CROSS JOIN LATERAL (
        SELECT (o.payload->>'attemptNo')::int AS attempt, o.status, o.created_at
        FROM outbox_events o
        WHERE o.dedup_key LIKE 'cancel:' || i.id::text || ':%'
        ORDER BY o.created_at DESC
        LIMIT 1
      ) last
      WHERE r.status = 'CANCEL_REQUESTED' AND i.status = 'ACCEPTED'
        AND i.external_task_id IS NOT NULL AND e.cancel_url_template IS NOT NULL
        AND last.status <> 'PENDING' AND last.created_at < ${before}
        AND (i.cancel_attempted_at IS NULL OR i.cancel_attempted_at < ${before})
        AND NOT EXISTS (
          SELECT 1 FROM run_events ev
          WHERE ev.run_id = r.id AND ev.type = 'invocation.cancel_sent'
            AND ev.payload->>'nodeId' = n.node_key
        )
    ) c
    WHERE "attemptNo" <= ${REMOTE_CANCEL_MAX_ATTEMPTS}
    LIMIT 200`;
  for (const r of rows)
    await runs.enqueueOutbox(
      db,
      'agent-cancel',
      { kind: 'cancel', invocationId: r.id, attemptNo: r.attemptNo },
      `cancel:${r.id}:${r.attemptNo}:rec:${now}`,
    );
  return rows.length;
}
