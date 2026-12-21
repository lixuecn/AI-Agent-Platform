import type { Job, Queue } from 'bullmq';
import type { Logger } from 'pino';
import { type AgentHealthJobData, healthProbeJobId } from '@agent-studio/contracts';
import {
  claimProbe,
  dueAgents,
  expireStaleLeases,
  type HealthDeps,
  probeAgent,
  pruneHealthChecks,
} from '@agent-studio/service-governance';

/**
 * 补漏扫描间隔：正常情况下每次探测完成后按到期时间投递下一周期的延时任务（60 秒 ± 10%），
 * tick 只负责首次探测与恢复丢失的任务（入队失败、Worker 崩溃），以及清理工作。
 */
export const HEALTH_TICK_MS = 15_000;
export const HEALTH_TICK_SCHEDULER = 'agent-health-tick';

/**
 * probe 任务选项：jobId 固定为“Agent + 到期时间”，同一周期只会有一个任务。
 * 失败（例如数据库短暂故障）先有限退避重试；最终失败后移除任务，tick 才能用同一 jobId 重新投递，
 * 否则保留的失败任务会让 BullMQ 把重新投递当作重复而忽略，该 Agent 将一直不再被探测。
 * 重复执行由 claimProbe 的条件认领保证幂等。
 */
export const PROBE_JOB_OPTS = {
  removeOnComplete: 1000,
  removeOnFail: true,
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
} as const;

/**
 * agent-health 队列（10 REQ-001，PRD FR-09）：
 * - tick：找出已到期的 Agent 投递 probe；清理过期探测记录；把过期租约转为待核对（核对由 13 完成）；
 * - probe：按到期时间认领该周期（重复或重放的任务认领不到），先投递下一周期的延时任务，再探测并更新健康状态。
 */
export function createHealthProcessor(
  deps: HealthDeps,
  queue: Queue<AgentHealthJobData>,
  logger: Logger,
) {
  const enqueue = (agentId: string, due: Date) =>
    queue.add(
      'probe',
      { kind: 'probe', agentId, due: due.toISOString() },
      {
        ...PROBE_JOB_OPTS,
        jobId: healthProbeJobId(agentId, due),
        delay: Math.max(0, due.getTime() - Date.now()),
      },
    );

  return async (job: Job<AgentHealthJobData>): Promise<void> => {
    const data = job.data;
    if (data.kind === 'probe') {
      const next = await claimProbe(deps.db, data.agentId, new Date(data.due));
      if (!next) return; // 该周期已被处理
      await enqueue(data.agentId, next);
      const r = await probeAgent(deps, data.agentId);
      if (r && !r.ok)
        logger.info(
          { agentId: data.agentId, status: r.status, reason: r.reason },
          'health probe failed',
        );
      return;
    }
    for (const { agentId, due } of await dueAgents(deps.db)) await enqueue(agentId, due);
    const pruned = await pruneHealthChecks(deps.db);
    const expired = await expireStaleLeases(deps.db);
    if (pruned > 0 || expired.length > 0)
      logger.info({ pruned, expiredLeases: expired.length }, 'governance housekeeping');
  };
}
