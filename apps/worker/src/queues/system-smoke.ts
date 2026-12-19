import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { smokeResultKey, type SmokeJobData } from '@agent-studio/contracts';

/** 冒烟处理器：把 echo 写回 Redis（TTL 60 秒），用于验证 API → Redis → Worker 链路。 */
export function createSmokeProcessor(redis: Redis, delayMs = 0) {
  return async (job: Job<SmokeJobData>): Promise<void> => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    const result = { id: job.data.id, echo: job.data.echo, processedAt: new Date().toISOString() };
    await redis.set(smokeResultKey(job.data.id), JSON.stringify(result), 'EX', 60);
  };
}
