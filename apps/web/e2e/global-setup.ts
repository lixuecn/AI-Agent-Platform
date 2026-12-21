import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import { Redis } from 'ioredis';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  migrateDatabase,
  resetDatabase,
} from '@agent-studio/database';
import { assertIsolatedRedis, rootEnv } from '../../../vitest.env.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../..');

/**
 * 13：启动 Worker 进程（Outbox 派发、调用执行、轮询）。只允许本地 http 地址（示例服务），
 * 不运行健康探测（避免其他用例的示例地址被标记离线）。返回关闭函数。
 */
function startWorker(env: Record<string, string | undefined>): () => Promise<void> {
  const child: ChildProcess = spawn(
    process.execPath,
    [path.join(ROOT, 'apps/worker/dist/main.js')],
    {
      env: {
        ...env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'warn',
        DATABASE_URL: env.DATABASE_URL_TEST,
        REDIS_URL: env.REDIS_URL_TEST,
        AGENT_ALLOW_INSECURE_ENDPOINTS: 'true',
        AGENT_HEALTH_CONCURRENCY: '0',
        CREDENTIALS_MASTER_KEY: process.env.E2E_CREDENTIALS_MASTER_KEY,
        PUBLIC_API_BASE_URL: 'http://localhost:3100/api/v1',
        STORAGE_LOCAL_DIR: path.join(ROOT, '.local/e2e-storage'),
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  );
  return () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
}

/**
 * E2E 前置：迁移并清空测试库、清空测试 Redis，并启动 Worker。
 * 否则一小时内重复运行会触发“同一 IP 每小时注册 10 次”的限流。
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const env = rootEnv();
  const dbUrl = assertTestDatabaseUrl(env.DATABASE_URL_TEST, env.DATABASE_URL);
  const redisUrl = assertIsolatedRedis(env.REDIS_URL_TEST, env.REDIS_URL);

  migrateDatabase(dbUrl);
  const prisma = createPrismaClient(dbUrl);
  try {
    await resetDatabase(prisma);
  } finally {
    await prisma.$disconnect();
  }
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  try {
    await redis.flushdb();
  } finally {
    redis.disconnect();
  }
  return startWorker(env);
}
