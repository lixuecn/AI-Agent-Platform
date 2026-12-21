import { spawn } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { QueueName, smokeResultKey } from '@agent-studio/contracts';
import { assertIsolatedRedis } from '../../../vitest.env.mjs';

const entry = path.resolve(import.meta.dirname, '../dist/main.js');
// 测试专用 Redis 库：避免正在运行的开发 Worker 抢走任务，让测试失去意义
const redisUrl = assertIsolatedRedis(process.env.REDIS_URL_TEST, process.env.REDIS_URL);
const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue(QueueName.SYSTEM_SMOKE, { connection: redis });

afterAll(async () => {
  await queue.close();
  redis.disconnect();
});

describe('graceful shutdown', () => {
  it('finishes the in-flight job before exiting with code 0 on SIGTERM', async () => {
    const child = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL_TEST,
        REDIS_URL: redisUrl,
        SMOKE_PROCESS_DELAY_MS: '2000',
        LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout!.on('data', (d) => (output += d));
    const exited = new Promise<number | null>((resolve) =>
      child.on('exit', (code) => resolve(code)),
    );

    // 等待 worker 启动
    const started = Date.now();
    while (!output.includes('worker started')) {
      if (Date.now() - started > 15_000) throw new Error(`worker did not start: ${output}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    const id = randomUUID();
    await queue.add('smoke', { id, echo: 'shutdown' }, { jobId: id });
    // 等待子进程确认开始处理这个任务（处理耗时 2 秒），再发送 SIGTERM
    const activeSince = Date.now();
    while (!output.split('\n').some((l) => l.includes('smoke job active') && l.includes(id))) {
      if (Date.now() - activeSince > 10_000) throw new Error(`job was not picked up: ${output}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    child.kill('SIGTERM');

    expect(await exited).toBe(0);
    expect(await redis.get(smokeResultKey(id))).not.toBeNull();
  });
});
