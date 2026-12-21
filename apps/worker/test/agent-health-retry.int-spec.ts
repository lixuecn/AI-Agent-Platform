import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Job, Queue, QueueEvents, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SafeHttpClient } from '@agent-studio/agent-gateway';
import { type AgentHealthJobData, healthProbeJobId, QueueName } from '@agent-studio/contracts';
import { createPrismaClient, type PrismaClient, resetDatabase } from '@agent-studio/database';
import { assertIsolatedRedis } from '../../../vitest.env.mjs';
import { createHealthProcessor, PROBE_JOB_OPTS } from '../src/queues/agent-health';
import { publishedAgent } from './health-fixtures';

const redisUrl = assertIsolatedRedis(process.env.REDIS_URL_TEST, process.env.REDIS_URL);
const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
const conn = new Redis(redisUrl, { maxRetriesPerRequest: null });
const client = new SafeHttpClient({ policy: { allowInsecure: true } });
const logger = pino({ level: 'silent' });

let server: http.Server;
let base: string;
let queue: Queue<AgentHealthJobData>;
let events: QueueEvents;
let worker: Worker<AgentHealthJobData> | undefined;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await resetDatabase(prisma);
  await conn.flushdb();
  queue = new Queue(QueueName.AGENT_HEALTH, { connection: conn });
  events = new QueueEvents(QueueName.AGENT_HEALTH, { connection: conn.duplicate() });
  await events.waitUntilReady();
});
afterAll(async () => {
  await worker?.close();
  await queue.close();
  await events.close();
  conn.disconnect();
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});

/** 前 n 次 $queryRaw 抛错，模拟数据库短暂故障。 */
function flakyDb(n: number): PrismaClient {
  let left = n;
  return new Proxy(prisma, {
    get(target, prop) {
      if (prop === '$queryRaw' && left > 0) {
        left -= 1;
        return () => Promise.reject(new Error('db temporarily unavailable'));
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

function startWorker(db: PrismaClient) {
  worker = new Worker<AgentHealthJobData>(
    QueueName.AGENT_HEALTH,
    createHealthProcessor({ db, redis: conn, client }, queue, logger),
    { connection: conn.duplicate(), concurrency: 1 },
  );
}

async function dueOf(agentId: string) {
  // tick 的 dueAgents 会建立状态行；这里直接建，并把到期时间设为过去
  const agent = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
  const due = new Date(Date.now() - 1000);
  await prisma.agentHealthState.create({
    data: { agentId, agentVersionId: agent.currentVersionId!, nextProbeAt: due },
  });
  return (await prisma.agentHealthState.findUniqueOrThrow({ where: { agentId } })).nextProbeAt;
}

const addProbe = (agentId: string, due: Date) =>
  queue.add(
    'probe',
    { kind: 'probe', agentId, due: due.toISOString() },
    { ...PROBE_JOB_OPTS, jobId: healthProbeJobId(agentId, due) }, // 与 Worker 内部投递相同的选项
  );

describe('10 CR2 probe 任务失败后的恢复', () => {
  it('认领前数据库短暂故障：任务退避重试后完成探测并投递下一周期', async () => {
    const agentId = await publishedAgent(prisma, base, `${base}/health`);
    const due = await dueOf(agentId);
    const job = await addProbe(agentId, due);
    startWorker(flakyDb(1));
    await job.waitUntilFinished(events, 15_000);
    expect(await prisma.agentHealthCheck.count({ where: { agentId } })).toBe(1);
    const state = await prisma.agentHealthState.findUniqueOrThrow({ where: { agentId } });
    expect(state.nextProbeAt.getTime()).toBeGreaterThan(Date.now() + 40_000);
    expect(await queue.getJob(healthProbeJobId(agentId, state.nextProbeAt))).toBeDefined();
    await worker!.close();
    worker = undefined;
  });

  it('重试用尽仍失败：任务被移除，tick 可用同一 jobId 重新投递并完成探测', async () => {
    const agentId = await publishedAgent(prisma, base, `${base}/health`);
    const due = await dueOf(agentId);
    const job = await addProbe(agentId, due);
    startWorker(flakyDb(3));
    await expect(job.waitUntilFinished(events, 15_000)).rejects.toThrow(/temporarily unavailable/);
    await worker!.close();
    worker = undefined;
    expect(await queue.getJob(job.id!)).toBeUndefined();
    expect(await prisma.agentHealthCheck.count({ where: { agentId } })).toBe(0);

    // 数据库恢复后，同一周期（到期时间未变）重新投递，不会被当作重复任务忽略
    const again = await addProbe(agentId, due);
    expect(again.id).toBe(job.id);
    startWorker(prisma);
    await (again as Job).waitUntilFinished(events, 15_000);
    expect(await prisma.agentHealthCheck.count({ where: { agentId } })).toBe(1);
    await worker!.close();
    worker = undefined;
  });
});
