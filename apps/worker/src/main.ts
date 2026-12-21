import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pino from 'pino';
import { SafeHttpClient } from '@agent-studio/agent-gateway';
import { type AgentHealthJobData, QueueName, type SmokeJobData } from '@agent-studio/contracts';
import { createPrismaClient } from '@agent-studio/database';
import { probeRedis } from './bootstrap/probe.js';
import { retryWithBackoff } from './bootstrap/retry.js';
import { loadWorkerConfig } from './config.js';
import {
  createHealthProcessor,
  HEALTH_TICK_MS,
  HEALTH_TICK_SCHEDULER,
} from './queues/agent-health.js';
import { createSmokeProcessor } from './queues/system-smoke.js';
import { installShutdown } from './shutdown.js';

async function main(): Promise<void> {
  const config = loadWorkerConfig();
  const logger = pino({ level: config.LOG_LEVEL, base: { service: 'worker' } });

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

  // 10：受控健康探测
  const closers: { name: string; close: () => Promise<unknown> }[] = [];
  if (config.AGENT_HEALTH_CONCURRENCY > 0) {
    const client = new SafeHttpClient({
      policy: {
        allowInsecure: config.NODE_ENV !== 'production' && config.AGENT_ALLOW_INSECURE_ENDPOINTS,
      },
    });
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

  installShutdown(
    [
      { name: 'smoke-worker', close: () => smokeWorker.close() },
      ...closers,
      { name: 'redis', close: async () => redis.quit() },
      { name: 'prisma', close: () => prisma.$disconnect() },
    ],
    { timeoutMs: config.WORKER_SHUTDOWN_TIMEOUT_MS, logger },
  );
  logger.info('worker started');
}

void main();
