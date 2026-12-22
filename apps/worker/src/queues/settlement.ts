import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { QueueName } from '@agent-studio/contracts';
import { acceptance, type PrismaClient } from '@agent-studio/database';

export interface SettlementJobData {
  kind: 'reconcile';
  jobId: string;
}

/** 单个任务验收后的结算与奖励对账（16 TASK-001.01）：差异写入对账告警（18 展示），不自动修正。 */
export async function reconcileJob(db: PrismaClient, jobId: string): Promise<number> {
  const diffs = await acceptance.reconcileSettlements(db, { jobId });
  return acceptance.recordReconcileAlerts(db, diffs);
}

export function startSettlement(
  db: PrismaClient,
  connection: Redis,
  logger: Logger,
  concurrency: number,
): { name: string; close: () => Promise<unknown> }[] {
  if (concurrency <= 0) return [];
  const worker = new Worker<SettlementJobData>(
    QueueName.SETTLEMENT,
    async (job) => {
      if (job.data.kind !== 'reconcile') return;
      const alerts = await reconcileJob(db, job.data.jobId);
      if (alerts > 0) logger.error({ jobId: job.data.jobId, alerts }, 'settlement reconcile diff');
    },
    { connection, concurrency },
  );
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'settlement job failed'),
  );
  worker.on('error', (err) => logger.warn({ err: err.message }, 'settlement worker error'));
  return [{ name: 'settlement-worker', close: () => worker.close() }];
}
