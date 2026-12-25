import { workerMetrics } from './infra/metrics.js';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pino from 'pino';
import { AgentGateway, SafeHttpClient } from '@agent-studio/agent-gateway';
import { artifactUrlKey, attachmentUrlKey, createStorageDriver } from '@agent-studio/agent-runtime';
import { type AgentHealthJobData, QueueName, type SmokeJobData } from '@agent-studio/contracts';
import { createPrismaClient, credentials } from '@agent-studio/database';
import { probeRedis } from './bootstrap/probe.js';
import { retryWithBackoff } from './bootstrap/retry.js';
import { loadWorkerConfig } from './config.js';
import {
  createHealthProcessor,
  HEALTH_TICK_MS,
  HEALTH_TICK_SCHEDULER,
} from './queues/agent-health.js';
import { startExecution } from './queues/execution.js';
import { startMetricsRollup } from './queues/agent-metrics.js';
import { startEventsRetention } from './queues/events-retention.js';
import { createSmokeProcessor } from './queues/system-smoke.js';
import { startRatingRollup } from './queues/rating-rollup.js';
import { startReviewReminder } from './queues/review-reminder.js';
import { startSettlement } from './queues/settlement.js';
import { installShutdown } from './shutdown.js';

async function main(): Promise<void> {
  const config = loadWorkerConfig();
  const logger = pino({
    level: config.LOG_LEVEL,
    base: { service: 'worker' },
    redact: [
      'authorization',
      'cookie',
      'password',
      'token',
      '*.authorization',
      '*.token',
      '*.password',
      'input',
      'attachments',
      '*.attachments',
    ],
  });

  const prisma = createPrismaClient(config.DATABASE_URL);

  // 启动时连接依赖，失败按指数退避重试，超过上限非零退出（01 REQ-003.01）
  try {
    await retryWithBackoff(
      async () => {
        await probeRedis(config.REDIS_URL);
        await prisma.$queryRaw`SELECT 1`;
      },
      {
        totalTimeoutMs: config.WORKER_STARTUP_TIMEOUT_MS,
        onRetry: (attempt, err, wait) =>
          logger.warn(
            { attempt, wait, err: (err as Error).message },
            'dependency not ready, retrying',
          ),
      },
    );
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'failed to connect dependencies, exiting');
    // 清理最多等 1 秒，不能阻止非零退出
    await Promise.race([
      prisma.$disconnect().catch(() => {}),
      new Promise((r) => setTimeout(r, 1000)),
    ]);
    process.exit(1);
  }

  // BullMQ Worker 要求 maxRetriesPerRequest = null
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  redis.on('error', (err) => logger.warn({ err: err.message }, 'redis error'));

  const smokeDelay = Number(process.env.SMOKE_PROCESS_DELAY_MS ?? 0);
  const smokeWorker = new Worker<SmokeJobData>(
    QueueName.SYSTEM_SMOKE,
    createSmokeProcessor(redis, smokeDelay),
    {
      connection: redis,
      concurrency: 1,
    },
  );
  smokeWorker.on('active', (job) => logger.info({ jobId: job.id }, 'smoke job active'));
  smokeWorker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'smoke job failed'),
  );
  smokeWorker.on('error', (err) => logger.warn({ err: err.message }, 'smoke worker error'));

  // 09 受控出站客户端：健康探测与调用共用
  const client = new SafeHttpClient({
    policy: {
      allowInsecure: config.NODE_ENV !== 'production' && config.AGENT_ALLOW_INSECURE_ENDPOINTS,
    },
  });
  // 10：受控健康探测
  const closers: { name: string; close: () => Promise<unknown> }[] = [];
  if (config.AGENT_HEALTH_CONCURRENCY > 0) {
    const healthQueue = new Queue<AgentHealthJobData>(QueueName.AGENT_HEALTH, {
      connection: redis,
    });
    await healthQueue.upsertJobScheduler(
      HEALTH_TICK_SCHEDULER,
      { every: HEALTH_TICK_MS },
      { name: 'tick', data: { kind: 'tick' }, opts: { removeOnComplete: 100, removeOnFail: 100 } },
    );
    const healthWorker = new Worker<AgentHealthJobData>(
      QueueName.AGENT_HEALTH,
      createHealthProcessor({ db: prisma, redis, client }, healthQueue, logger),
      { connection: redis, concurrency: config.AGENT_HEALTH_CONCURRENCY },
    );
    healthWorker.on('failed', (job, err) =>
      logger.error({ jobId: job?.id, err: err.message }, 'agent-health job failed'),
    );
    healthWorker.on('error', (err) =>
      logger.warn({ err: err.message }, 'agent-health worker error'),
    );
    closers.push(
      { name: 'agent-health-worker', close: () => healthWorker.close() },
      { name: 'agent-health-queue', close: () => healthQueue.close() },
    );
  }

  // 10：调用指标按小时回算（每 METRICS_ROLLUP_MS 一次，单并发）
  closers.push(...(await startMetricsRollup(prisma, redis, logger)));
  // 14：运行事件保留清理（每日）
  closers.push(...(await startEventsRetention(prisma, redis, logger)));

  // 13：Outbox 派发、调用执行、异步轮询与恢复核对
  const wrapper = config.CREDENTIALS_MASTER_KEY
    ? credentials.createEnvKeyWrapper(config.CREDENTIALS_MASTER_KEY)
    : null;
  if (!wrapper) logger.warn('CREDENTIALS_MASTER_KEY 未配置：外部调用会因凭据不可用而失败');
  const gateway = new AgentGateway({
    client,
    credentials: {
      async resolve(target) {
        if (!wrapper || !target.agentVersionId) throw new Error('credential unavailable');
        const v = await prisma.agentVersion.findUniqueOrThrow({
          where: { id: target.agentVersionId },
          select: { credentialRef: true },
        });
        if (!v.credentialRef) throw new Error('credential unavailable');
        return credentials.resolveForInvocation(
          prisma,
          wrapper,
          v.credentialRef,
          target.agentVersionId,
        );
      },
    },
  });
  const producer = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 1000,
  });
  producer.on('error', () => {});
  const execution = await startExecution(
    {
      db: prisma,
      gateway,
      client,
      storage: createStorageDriver(config),
      logger,
      attachmentKey: config.CREDENTIALS_MASTER_KEY
        ? attachmentUrlKey(config.CREDENTIALS_MASTER_KEY)
        : null,
      artifactKey: config.CREDENTIALS_MASTER_KEY
        ? artifactUrlKey(config.CREDENTIALS_MASTER_KEY)
        : null,
      publicApiBaseUrl: config.PUBLIC_API_BASE_URL,
      credentialWrapper: wrapper,
    },
    {
      dispatchConcurrency: config.AGENT_DISPATCH_CONCURRENCY,
      statusConcurrency: config.AGENT_STATUS_CONCURRENCY,
      artifactConcurrency: config.ARTIFACT_INGEST_CONCURRENCY,
      workflowConcurrency: config.WORKFLOW_CONTROL_CONCURRENCY,
      workerConnection: redis,
      producerConnection: producer,
    },
  );

  // 16：验收后对账、待验收提醒与超期转人工、评分统计
  closers.push(...startSettlement(prisma, redis, logger, config.SETTLEMENT_CONCURRENCY));
  if (config.REVIEW_REMIND_HOURS > 0)
    closers.push(
      ...(await startReviewReminder(prisma, redis, producer, logger, {
        remindHours: config.REVIEW_REMIND_HOURS,
        escalateDays: config.REVIEW_ESCALATE_DAYS,
      })),
    );
  if (config.RATING_ROLLUP_ENABLED)
    closers.push(...(await startRatingRollup(prisma, redis, logger)));

  if (config.METRICS_PORT)
    closers.unshift(await workerMetrics(config.METRICS_PORT, producer, prisma));
  installShutdown(
    [
      { name: 'smoke-worker', close: () => smokeWorker.close() },
      ...execution,
      ...closers,
      { name: 'redis-producer', close: async () => producer.quit() },
      { name: 'redis', close: async () => redis.quit() },
      { name: 'prisma', close: () => prisma.$disconnect() },
    ],
    { timeoutMs: config.WORKER_SHUTDOWN_TIMEOUT_MS, logger },
  );
  logger.info('worker started');
}

void main();
