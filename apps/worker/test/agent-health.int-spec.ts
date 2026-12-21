import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { healthProbeJobId, QueueName } from '@agent-studio/contracts';
import { createPrismaClient, resetDatabase } from '@agent-studio/database';
import { assertIsolatedRedis } from '../../../vitest.env.mjs';
import { publishedAgent } from './health-fixtures';

const entry = path.resolve(import.meta.dirname, '../dist/main.js');
const redisUrl = assertIsolatedRedis(process.env.REDIS_URL_TEST, process.env.REDIS_URL);
const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await resetDatabase(prisma);
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  await redis.flushdb();
  redis.disconnect();
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});

describe('10 REQ-001 agent-health 队列（真实 Worker 进程）', () => {
  it('调度 tick 认领已发布 Agent 并探测，写入探测记录与健康状态；SIGTERM 正常退出', async () => {
    const agentId = await publishedAgent(prisma, base, `${base}/health`);
    const child = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: process.env.DATABASE_URL_TEST,
        REDIS_URL: redisUrl,
        AGENT_ALLOW_INSECURE_ENDPOINTS: 'true',
        LOG_LEVEL: 'warn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout!.on('data', (d) => (output += d));
    child.stderr!.on('data', (d) => (output += d));
    const exited = new Promise<number | null>((resolve) =>
      child.on('exit', (code) => resolve(code)),
    );
    try {
      const started = Date.now();
      while ((await prisma.agentHealthCheck.count({ where: { agentId } })) === 0) {
        if (Date.now() - started > 20_000) throw new Error(`no health check recorded: ${output}`);
        await new Promise((r) => setTimeout(r, 200));
      }
      const check = await prisma.agentHealthCheck.findFirstOrThrow({ where: { agentId } });
      expect(check).toMatchObject({ ok: true, status: 'UNKNOWN' });
      const state = await prisma.agentHealthState.findUniqueOrThrow({ where: { agentId } });
      expect(state.nextProbeAt.getTime()).toBeGreaterThan(Date.now() + 40_000);
      // 下一周期按到期时间投递为延时任务（jobId 由 Agent 与到期时间决定）
      const conn = new Redis(redisUrl, { maxRetriesPerRequest: null });
      const queue = new Queue(QueueName.AGENT_HEALTH, { connection: conn });
      try {
        const job = await queue.getJob(healthProbeJobId(agentId, state.nextProbeAt));
        expect(job?.data).toEqual({ kind: 'probe', agentId, due: state.nextProbeAt.toISOString() });
        expect(await job?.isDelayed()).toBe(true);
      } finally {
        await queue.close();
        conn.disconnect();
      }
    } finally {
      child.kill('SIGTERM');
    }
    expect(await exited).toBe(0);
  });
});
