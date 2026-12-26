import { Queue, Worker } from 'bullmq';
import { runChannel } from '@agent-studio/contracts';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
  type AgentTestStatusJobData,
  type BreakerJobData,
  type ArtifactIngestJobData,
  type DeltaFlushJobData,
  type RemoteCancelJobData,
  type WebhookJobData,
  type DispatchJobData,
  QueueName,
  type ReconcileJobData,
  type RecoveryJobData,
  type StatusJobData,
  type WorkflowControlJobData,
} from '@agent-studio/contracts';
import { pollAgentTest } from '../execution/agent-test-poll.js';
import { ArtifactRetryLater, ingestArtifacts } from '../execution/artifacts.js';
import { dispatchNode } from '../execution/dispatch.js';
import { handleFailover } from '../execution/failover.js';
import { evaluateBreaker } from '@agent-studio/service-governance';
import { advanceWorkflow } from '../execution/orchestrator.js';
import type { ExecDeps } from '../execution/deps.js';
import { RECOVERY_TICK_MS, recoverOnce } from '../execution/recovery.js';
import { applyReconcile } from '../execution/reconcile.js';
import { pollInvocation } from '../execution/status.js';
import { cancelRemote } from '../execution/cancel.js';
import { flushDeltas, processWebhookEvent } from '../execution/webhook.js';
import { startOutboxLoop } from '../outbox/dispatcher.js';

export const RECOVERY_SCHEDULER = 'job-recovery-tick';

export interface ExecutionOptions {
  dispatchConcurrency: number;
  statusConcurrency: number;
  /** 14 产物入库并发；0 表示不消费该队列 */
  artifactConcurrency?: number;
  /** 15 工作流推进并发；0 表示不消费该队列 */
  workflowConcurrency?: number;
  /** BullMQ Worker 阻塞连接（maxRetriesPerRequest = null） */
  workerConnection: Redis;
  /** 生产者连接：快速失败，Redis 不可用时 Outbox 保持 PENDING */
  producerConnection: Redis;
  outboxIntervalMs?: number;
}

/**
 * 13 执行链路：Outbox 派发器 + agent-dispatch / agent-status 消费者 + job-recovery 定时核对。
 * 返回关闭函数（按启动的逆序关闭）。
 */
export async function startExecution(
  baseDeps: ExecDeps,
  o: ExecutionOptions,
): Promise<{ name: string; close: () => Promise<unknown> }[]> {
  const { logger } = baseDeps;
  const producer = { connection: o.producerConnection };
  const queues: Record<string, Queue> = Object.fromEntries(
    [
      QueueName.AGENT_DISPATCH,
      QueueName.AGENT_STATUS,
      QueueName.ARTIFACT_INGEST,
      QueueName.SETTLEMENT,
      QueueName.WORKFLOW_CONTROL,
    ].map((name) => [name, new Queue(name, producer)]),
  );
  const closers: { name: string; close: () => Promise<unknown> }[] = [];
  // 提交后通知（13 DES-008）：发布 Run 最新事件序号；失败只告警，订阅方按序号补拉
  const notifyRuns = async (runIds: Iterable<string>) => {
    for (const runId of new Set(runIds)) {
      try {
        const run = await baseDeps.db.run.findUnique({
          where: { id: runId },
          select: { lastEventSeq: true },
        });
        if (run) await o.producerConnection.publish(runChannel(runId), String(run.lastEventSeq));
      } catch (e) {
        logger.warn({ err: (e as Error).message, runId }, 'run event notify failed');
      }
    }
  };
  // 事件事务提交后立即通知（14 CR I-07）：调用发出、每个产物入库后，不必等整个任务结束
  const deps: ExecDeps = { ...baseDeps, notify: baseDeps.notify ?? ((id) => notifyRuns([id])) };
  const watch = (w: Worker, name: string, log: Logger) => {
    w.on('failed', (job, err) =>
      log.error({ jobId: job?.id, err: err.message }, `${name} job failed`),
    );
    w.on('error', (err) => log.warn({ err: err.message }, `${name} worker error`));
  };

  if (o.dispatchConcurrency > 0) {
    const w = new Worker<DispatchJobData>(
      QueueName.AGENT_DISPATCH,
      async (job) => {
        const r = await dispatchNode(deps, job.data.nodeRunId);
        logger.info({ nodeRunId: job.data.nodeRunId, result: r }, 'dispatch processed');
        if (r !== 'skipped') {
          const n = await deps.db.nodeRun.findUnique({
            where: { id: job.data.nodeRunId },
            select: { runId: true },
          });
          if (n) await notifyRuns([n.runId]);
        }
      },
      { connection: o.workerConnection, concurrency: o.dispatchConcurrency },
    );
    watch(w, 'agent-dispatch', logger);
    closers.push({ name: 'agent-dispatch-worker', close: () => w.close() });
  }
  if (o.statusConcurrency > 0) {
    const w = new Worker<
      | StatusJobData
      | ReconcileJobData
      | AgentTestStatusJobData
      | WebhookJobData
      | DeltaFlushJobData
      | RemoteCancelJobData
      | BreakerJobData
    >(
      QueueName.AGENT_STATUS,
      async (job) => {
        // 21：调用结果写入后的熔断评估（不涉及 Run 事件）
        if (job.data.kind === 'breaker') {
          const state = await evaluateBreaker(deps.db, job.data.agentId);
          logger.debug({ agentId: job.data.agentId, state }, 'breaker evaluated');
          return;
        }
        // 20：回调 Inbox（终态以立即查询确认）、流式片段刷写、远程取消
        if (job.data.kind === 'webhook') {
          const r = await processWebhookEvent(deps, job.data.webhookEventId);
          logger.info({ webhookEventId: job.data.webhookEventId, ...r }, 'webhook processed');
          if (r.result !== 'skipped') await notifyRuns([r.runId]);
          return;
        }
        if (job.data.kind === 'delta-flush') {
          const r = await flushDeltas(deps, job.data.invocationId);
          logger.debug({ invocationId: job.data.invocationId, ...r }, 'deltas flushed');
          if (r.result === 'flushed') await notifyRuns([r.runId]);
          return;
        }
        if (job.data.kind === 'cancel') {
          const r = await cancelRemote(deps, job.data.invocationId, job.data.attemptNo);
          logger.info({ invocationId: job.data.invocationId, ...r }, 'remote cancel processed');
          if (r.result !== 'skipped') await notifyRuns([r.runId]);
          return;
        }
        // 09 长任务支持：接口测试的后台端到端查询（不涉及 Run，无需通知）
        if (job.data.kind === 'agent-test') {
          const { recordId, pollNo } = job.data;
          const r = await pollAgentTest(deps, recordId, pollNo);
          logger.debug({ recordId, pollNo, result: r }, 'agent test polled');
          return;
        }
        // 18：判定成功的核对，向服务方查询一次结果
        if (job.data.kind === 'reconcile') {
          const { reconciliationId } = job.data;
          const r = await applyReconcile(deps, reconciliationId);
          logger.info({ reconciliationId, result: r }, 'reconcile processed');
          if (r !== 'skipped') {
            const rec = await deps.db.invocationReconciliation.findUnique({
              where: { id: reconciliationId },
              select: { runId: true },
            });
            if (rec) await notifyRuns([rec.runId]);
          }
          return;
        }
        const r = await pollInvocation(deps, job.data.invocationId, job.data.pollNo);
        logger.debug(
          { invocationId: job.data.invocationId, pollNo: job.data.pollNo, result: r },
          'status polled',
        );
        if (r !== 'skipped') {
          const inv = await deps.db.agentInvocation.findUnique({
            where: { id: job.data.invocationId },
            select: { nodeRun: { select: { runId: true } } },
          });
          if (inv?.nodeRun) await notifyRuns([inv.nodeRun.runId]);
        }
      },
      { connection: o.workerConnection, concurrency: o.statusConcurrency },
    );
    watch(w, 'agent-status', logger);
    closers.push({ name: 'agent-status-worker', close: () => w.close() });
  }

  if ((o.artifactConcurrency ?? 2) > 0) {
    const w = new Worker<ArtifactIngestJobData>(
      QueueName.ARTIFACT_INGEST,
      async (job) => {
        const { nodeRunId } = job.data;
        const n = await deps.db.nodeRun.findUnique({
          where: { id: nodeRunId },
          select: {
            runId: true,
            nodeKey: true,
            run: { select: { jobId: true } },
            invocation: { select: { id: true } },
          },
        });
        try {
          const r = await ingestArtifacts(deps, nodeRunId);
          logger.info(
            {
              requestId: job.id,
              jobId: n?.run.jobId,
              runId: n?.runId,
              nodeId: n?.nodeKey,
              invocationId: n?.invocation?.id,
              nodeRunId,
              result: r,
            },
            'artifact ingest processed',
          );
        } finally {
          // 部分产物已入库后重试或失败时，已写入的事件同样需要通知
          if (n) await notifyRuns([n.runId]);
        }
      },
      { connection: o.workerConnection, concurrency: o.artifactConcurrency ?? 2 },
    );
    w.on('failed', (job, err) => {
      if (err instanceof ArtifactRetryLater || err.name === 'ArtifactRetryLater')
        logger.warn({ jobId: job?.id, err: err.message }, 'artifact ingest retry scheduled');
      else logger.error({ jobId: job?.id, err: err.message }, 'artifact-ingest job failed');
    });
    w.on('error', (err) => logger.warn({ err: err.message }, 'artifact-ingest worker error'));
    closers.push({ name: 'artifact-ingest-worker', close: () => w.close() });
  }

  if ((o.workflowConcurrency ?? 2) > 0) {
    // 15 编排器：模板 Run 的唯一推进者。同一 Run 的并发推进由 lockRun 串行化
    const w = new Worker<WorkflowControlJobData>(
      QueueName.WORKFLOW_CONTROL,
      async (job) => {
        // 21：故障切换（单服务与模板任务共用；事务外匹配，锁内复核后切换、请求确认或按失败收尾）
        if (job.data.kind === 'failover') {
          const r = await handleFailover(deps, job.data.nodeRunId, job.data.invocationId);
          if (r !== 'skipped') {
            const n = await deps.db.nodeRun.findUnique({
              where: { id: job.data.nodeRunId },
              select: { runId: true },
            });
            if (n) await notifyRuns([n.runId]);
          }
          return;
        }
        const r = await advanceWorkflow(deps, job.data.runId);
        logger.info({ runId: job.data.runId, result: r }, 'workflow advanced');
      },
      { connection: o.workerConnection, concurrency: o.workflowConcurrency ?? 2 },
    );
    watch(w, 'workflow-control', logger);
    closers.push({ name: 'workflow-control-worker', close: () => w.close() });
  }

  const recoveryQueue = new Queue<RecoveryJobData>(QueueName.JOB_RECOVERY, {
    connection: o.workerConnection,
  });
  await recoveryQueue.upsertJobScheduler(
    RECOVERY_SCHEDULER,
    { every: RECOVERY_TICK_MS },
    { name: 'tick', data: { kind: 'tick' }, opts: { removeOnComplete: 100, removeOnFail: 100 } },
  );
  const recovery = new Worker<RecoveryJobData>(
    QueueName.JOB_RECOVERY,
    async () => {
      const { runIds, ...r } = await recoverOnce(deps);
      if (Object.values(r).some((v) => v > 0)) logger.info(r, 'job recovery');
      await notifyRuns(runIds);
    },
    { connection: o.workerConnection, concurrency: 1 },
  );
  watch(recovery, 'job-recovery', logger);

  const stopOutbox = startOutboxLoop(deps.db, queues, logger, o.outboxIntervalMs);
  closers.push(
    { name: 'job-recovery-worker', close: () => recovery.close() },
    { name: 'job-recovery-queue', close: () => recoveryQueue.close() },
    { name: 'outbox', close: stopOutbox },
    ...Object.entries(queues).map(([name, q]) => ({
      name: `queue:${name}`,
      close: () => q.close(),
    })),
  );
  return closers;
}
