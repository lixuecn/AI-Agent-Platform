import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { QueueName, RUN_EVENT_RETENTION_DAYS } from '@agent-studio/contracts';
import type { PrismaClient } from '@agent-studio/database';

export const EVENTS_RETENTION_SCHEDULER = 'run-events-retention';
const DAY_MS = 24 * 60 * 60_000;
/** 每批最多删除的事件数（DES-005） */
export const RETENTION_BATCH = 5000;
/** 单次任务最多执行的批数：剩余的留到下一天，避免长时间占用 */
const MAX_BATCHES = 200;

/**
 * 14 DES-005：分批删除终态超过 30 天的 Run 的事件；Run、节点、调用、费用与产物元数据保留（快照仍可获取）。
 * 未完成的任务不清理（PRD §10.2）：Run 仍是任务当前 Run 且任务未结束（例如待验收、争议中）时保留。
 * 数据库触发器只在本事务设置 app.run_events_retention 时放行删除，并复核 Run 终态与时间。
 */
export async function pruneRunEvents(
  db: PrismaClient,
  opts: { batch?: number; maxBatches?: number } = {},
): Promise<number> {
  const batch = opts.batch ?? RETENTION_BATCH;
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? MAX_BATCHES); i++) {
    const deleted = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.run_events_retention', 'on', true)`;
      return tx.$executeRaw`
        DELETE FROM run_events WHERE (run_id, seq) IN (
          SELECT e.run_id, e.seq
          FROM run_events e
          JOIN runs r ON r.id = e.run_id
          JOIN jobs j ON j.id = r.job_id
          WHERE r.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED')
            AND r.finished_at < clock_timestamp() - ${RUN_EVENT_RETENTION_DAYS} * interval '1 day'
            AND (j.current_run_id IS DISTINCT FROM r.id
                 OR j.status IN ('COMPLETED', 'FAILED', 'CANCELLED'))
          -- 按序删除：每个 Run 只会删去一段前缀，不在中间留下空洞（CR I-04）
          ORDER BY e.run_id, e.seq
          LIMIT ${batch})`;
    });
    total += deleted;
    if (deleted < batch) break;
  }
  return total;
}

/** 每日执行一次（单并发）。 */
export async function startEventsRetention(
  db: PrismaClient,
  connection: Redis,
  logger: Logger,
): Promise<{ name: string; close: () => Promise<unknown> }[]> {
  const queue = new Queue(QueueName.EVENTS_RETENTION, { connection });
  await queue.upsertJobScheduler(
    EVENTS_RETENTION_SCHEDULER,
    { every: DAY_MS },
    { name: 'prune', data: {}, opts: { removeOnComplete: 30, removeOnFail: 30 } },
  );
  const worker = new Worker(
    QueueName.EVENTS_RETENTION,
    async () => {
      const deleted = await pruneRunEvents(db);
      if (deleted > 0) logger.info({ deleted }, 'run events pruned');
    },
    { connection, concurrency: 1 },
  );
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'events-retention job failed'),
  );
  worker.on('error', (err) => logger.warn({ err: err.message }, 'events-retention worker error'));
  return [
    { name: 'events-retention-worker', close: () => worker.close() },
    { name: 'events-retention-queue', close: () => queue.close() },
  ];
}
