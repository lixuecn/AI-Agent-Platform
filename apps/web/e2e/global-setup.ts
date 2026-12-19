import { Redis } from 'ioredis';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  migrateDatabase,
  resetDatabase,
} from '@agent-studio/database';
import { assertIsolatedRedis, rootEnv } from '../../../vitest.env.mjs';

/**
 * E2E 前置：迁移并清空测试库、清空测试 Redis。
 * 否则一小时内重复运行会触发“同一 IP 每小时注册 10 次”的限流。
 */
export default async function globalSetup(): Promise<void> {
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
}
