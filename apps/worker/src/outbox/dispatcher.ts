import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import { type OutboxTopic, outboxJobId, QueueName } from '@agent-studio/contracts';
import type { PrismaClient } from '@agent-studio/database';

export const OUTBOX_BATCH = 50;
export const OUTBOX_MAX_ATTEMPTS = 10;
/** 单次入队超时：Redis 不可用时快速失败，Outbox 保持 PENDING 等待退避后重试 */
const ADD_TIMEOUT_MS = 2_000;

/** Outbox 主题 → 队列（REQ-005）。 */
export const TOPIC_QUEUE: Record<OutboxTopic, string> = {
  'agent-dispatch': QueueName.AGENT_DISPATCH,
  'agent-status': QueueName.AGENT_STATUS,
  'artifact-ingest': QueueName.ARTIFACT_INGEST,
  settlement: QueueName.SETTLEMENT,
  'workflow-control': QueueName.WORKFLOW_CONTROL,
  // 18：核对查询与状态查询同属向服务方查询结果，共用队列与并发
  'invocation-reconcile': QueueName.AGENT_STATUS,
  // 09 长任务支持：接口测试的后台端到端查询
  'agent-test-status': QueueName.AGENT_STATUS,
  // 20：回调 Inbox 处理（终态确认查询、流式片段刷写）与远程取消，都是对外部调用状态的推进
  'agent-webhook': QueueName.AGENT_STATUS,
  'agent-cancel': QueueName.AGENT_STATUS,
  // 21：调用结果写入后的熔断评估（轻量查询，与状态推进同队列）
  'agent-breaker': QueueName.AGENT_STATUS,
  // 21：故障切换属于编排推进（模板与单服务任务共用）
  'node-failover': QueueName.WORKFLOW_CONTROL,
};

/**
 * 队列任务选项：处理失败（如数据库短暂故障）有限重试；最终失败后移除，恢复器可重新投递。
 * 处理器本身以数据库条件更新保证幂等，重复投递不会重复调用。
 */
export const EXEC_JOB_OPTS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: 1000,
  removeOnFail: true,
} as const;

interface Row {
  id: string;
  topic: string;
  payload: unknown;
  delay_ms: number;
  attempts: number;
}

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('queue add timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });

/** 失败退避：2^n 秒，上限 60 秒。 */
export const outboxBackoffMs = (attempts: number) => Math.min(1000 * 2 ** attempts, 60_000);

/**
 * Outbox 派发器（13 DES-004）：`FOR UPDATE SKIP LOCKED` 批量读取到期的 PENDING 事件并投递到队列。
 * BullMQ jobId 由事件 ID 稳定映射，多个派发器并行或重复投递时队列去重；数据库唯一业务键是最终幂等保障。
 * Redis 不可用时本批停止，事件保持 PENDING，按退避重试；连续失败 10 次标记 FAILED 并告警。
 * 返回本批成功投递的条数。
 */
export async function dispatchOutboxBatch(
  db: PrismaClient,
  queues: Record<string, Queue>,
  logger: Logger,
): Promise<number> {
  return db.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<Row[]>`
        SELECT id, topic, payload, delay_ms, attempts FROM outbox_events
        WHERE status = 'PENDING' AND next_attempt_at <= clock_timestamp()
        ORDER BY next_attempt_at
        LIMIT ${OUTBOX_BATCH}
        FOR UPDATE SKIP LOCKED`;
      let sent = 0;
      for (const row of rows) {
        const queue = queues[TOPIC_QUEUE[row.topic as OutboxTopic] ?? ''];
        try {
          if (!queue) throw new Error(`未知的 Outbox 主题：${row.topic}`);
          await withTimeout(
            queue.add(row.topic, row.payload, {
              ...EXEC_JOB_OPTS,
              jobId: outboxJobId(row.id),
              delay: row.delay_ms,
            }),
            ADD_TIMEOUT_MS,
          );
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: {
              status: 'SENT',
              sentAt: new Date(),
              attempts: row.attempts + 1,
              lastError: null,
            },
          });
          sent += 1;
        } catch (e) {
          const attempts = row.attempts + 1;
          const failed = attempts >= OUTBOX_MAX_ATTEMPTS;
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: {
              attempts,
              status: failed ? 'FAILED' : 'PENDING',
              nextAttemptAt: new Date(Date.now() + outboxBackoffMs(attempts)),
              lastError: (e as Error).message.slice(0, 500),
            },
          });
          if (failed)
            logger.error({ outboxId: row.id, topic: row.topic }, 'outbox event FAILED (alert)');
          else
            logger.warn({ outboxId: row.id, err: (e as Error).message }, 'outbox enqueue failed');
          // 队列不可用：本批剩余事件不再尝试（保持 PENDING，不累计失败次数）
          break;
        }
      }
      return sent;
    },
    { timeout: 60_000 },
  );
}

/** 轮询循环：有事件时连续处理，空闲时按间隔等待。返回停止函数。 */
export function startOutboxLoop(
  db: PrismaClient,
  queues: Record<string, Queue>,
  logger: Logger,
  intervalMs = 500,
): () => Promise<void> {
  let stopped = false;
  let wake: (() => void) | null = null;
  const loop = (async () => {
    while (!stopped) {
      let n = 0;
      try {
        n = await dispatchOutboxBatch(db, queues, logger);
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'outbox batch error');
      }
      if (n < OUTBOX_BATCH && !stopped)
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, intervalMs);
        });
    }
  })();
  return async () => {
    stopped = true;
    wake?.();
    await loop;
  };
}
