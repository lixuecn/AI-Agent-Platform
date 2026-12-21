import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { METRICS_ROLLUP_MS, QueueName } from '@agent-studio/contracts';
import type { PrismaClient } from '@agent-studio/database';
import { pruneMetrics, rollupMetrics } from '@agent-studio/service-governance';

export const METRICS_SCHEDULER = 'agent-metrics-rollup';

/** 10 DES-003：按固定周期回算水位之后有变化的小时窗口（全局互斥、幂等 upsert），并清理保留期之前的窗口。 */
export async function startMetricsRollup(
  db: PrismaClient,
  connection: Redis,
  logger: Logger,
): Promise<{ name: string; close: () => Promise<unknown> }[]> {
  const queue = new Queue(QueueName.AGENT_METRICS, { connection });
  await queue.upsertJobScheduler(
    METRICS_SCHEDULER,
    { every: METRICS_ROLLUP_MS },
    { name: 'rollup', data: {}, opts: { removeOnComplete: 100, removeOnFail: 100 } },
  );
  const worker = new Worker(
    QueueName.AGENT_METRICS,
    async () => {
      const rows = await rollupMetrics(db);
      const pruned = await pruneMetrics(db);
      logger.debug({ rows, pruned }, 'agent metrics rolled up');
    },
    { connection, concurrency: 1 },
  );
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'agent-metrics job failed'),
  );
  worker.on('error', (err) => logger.warn({ err: err.message }, 'agent-metrics worker error'));
  return [
    { name: 'agent-metrics-worker', close: () => worker.close() },
    { name: 'agent-metrics-queue', close: () => queue.close() },
  ];
}
