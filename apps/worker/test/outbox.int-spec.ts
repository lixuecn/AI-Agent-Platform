import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { outboxJobId, QueueName } from '@agent-studio/contracts';
import { createPrismaClient, resetDatabase, runs } from '@agent-studio/database';
import { assertIsolatedRedis } from '../../../vitest.env.mjs';
import { dispatchOutboxBatch, TOPIC_QUEUE } from '../src/outbox/dispatcher';
import { startExecution } from '../src/queues/execution';
import { acceptJob, makeDeps, publishAgent, startStub, stateOf, syncOk } from './exec-fixtures';

const redisUrl = assertIsolatedRedis(process.env.REDIS_URL_TEST, process.env.REDIS_URL);
const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
const logger = pino({ level: 'silent' });
let redis: Redis;
let queues: Record<string, Queue>;
beforeAll(() => {
  redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  queues = Object.fromEntries(
    Object.values(TOPIC_QUEUE).map((q) => [q, new Queue(q, { connection: redis })]),
  );
});
afterAll(async () => {
  await Promise.all(Object.values(queues).map((q) => q.close()));
  redis.disconnect();
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  await redis.flushdb();
});

const add = (i: number) =>
  runs.enqueueOutbox(
    db,
    'agent-dispatch',
    { kind: 'dispatch', nodeRunId: `n${i}` },
    `k${i}`,
    i === 0 ? 5000 : 0,
  );

describe('13 REQ-005 Outbox 派发', () => {
  it('投递到对应队列：jobId 由事件 ID 稳定映射、延迟保留、载荷只含 ID；重复派发不重复入队', async () => {
    for (let i = 0; i < 3; i += 1) await add(i);
    expect(await dispatchOutboxBatch(db, queues, logger)).toBe(3);
    const rows = await db.outboxEvent.findMany();
    expect(rows.every((r) => r.status === 'SENT')).toBe(true);
    const q = queues[QueueName.AGENT_DISPATCH]!;
    const delayed = await q.getJob(outboxJobId(rows.find((r) => r.dedupKey === 'k0')!.id));
    expect(delayed?.opts.delay).toBe(5000);
    expect(delayed?.data).toEqual({ kind: 'dispatch', nodeRunId: 'n0' });
    // 已投递的事件不会再被读取
    expect(await dispatchOutboxBatch(db, queues, logger)).toBe(0);
    // 即使状态被回退（模拟提交前崩溃后的重放），同一事件也只有一个队列任务
    await db.outboxEvent.updateMany({ data: { status: 'PENDING' } });
    await dispatchOutboxBatch(db, queues, logger);
    expect(await q.getJobCounts('waiting', 'delayed')).toEqual({ waiting: 2, delayed: 1 });
  });

  it('两个派发器并行：每条事件只入队一次', async () => {
    for (let i = 1; i <= 120; i += 1) await add(i);
    const [a, b, c] = await Promise.all([
      dispatchOutboxBatch(db, queues, logger),
      dispatchOutboxBatch(db, queues, logger),
      dispatchOutboxBatch(db, queues, logger),
    ]);
    expect(a + b + c).toBe(120);
    while ((await dispatchOutboxBatch(db, queues, logger)) > 0);
    const counts = await queues[QueueName.AGENT_DISPATCH]!.getJobCounts('waiting');
    expect(counts.waiting).toBe(120);
  });

  it('Redis 不可用：事件保持 PENDING 并退避；恢复后投递；连续失败 10 次标记 FAILED', async () => {
    await add(1);
    const down = new Redis('redis://127.0.0.1:1', {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: true,
    });
    down.on('error', () => {});
    const broken = {
      [QueueName.AGENT_DISPATCH]: new Queue(QueueName.AGENT_DISPATCH, { connection: down }),
    };
    expect(await dispatchOutboxBatch(db, broken, logger)).toBe(0);
    let row = await db.outboxEvent.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    // 退避未到期时不再尝试
    expect(await dispatchOutboxBatch(db, queues, logger)).toBe(0);
    await db.outboxEvent.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1) } });
    expect(await dispatchOutboxBatch(db, queues, logger)).toBe(1);
    row = await db.outboxEvent.findFirstOrThrow();
    expect(row.status).toBe('SENT');

    await add(2);
    await db.outboxEvent.updateMany({ where: { dedupKey: 'k2' }, data: { attempts: 9 } });
    await dispatchOutboxBatch(db, broken, logger);
    expect((await db.outboxEvent.findUniqueOrThrow({ where: { dedupKey: 'k2' } })).status).toBe(
      'FAILED',
    );
    await broken[QueueName.AGENT_DISPATCH].close().catch(() => undefined);
    down.disconnect();
  });
});

describe('13 完整链路（Outbox → BullMQ → dispatch Worker）', () => {
  it('受理后的任务由派发器投递并执行到待验收', async () => {
    const stub = await startStub();
    const deps = makeDeps(db, mkdtempSync(path.join(os.tmpdir(), 'worker-storage-')));
    const workerConn = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const producer = new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
    const closers = await startExecution(deps, {
      dispatchConcurrency: 2,
      statusConcurrency: 2,
      workerConnection: workerConn,
      producerConnection: producer,
      outboxIntervalMs: 100,
    });
    try {
      stub.set((req) => syncOk(req));
      const a = await publishAgent(db, stub.base);
      const ids = await acceptJob(db, a);
      const started = Date.now();
      while ((await stateOf(db, ids)).job.status !== 'REVIEWING') {
        if (Date.now() - started > 15_000) throw new Error('未在 15 秒内完成');
        await new Promise((r) => setTimeout(r, 100));
      }
      expect((await stateOf(db, ids)).run.status).toBe('SUCCEEDED');
    } finally {
      for (const c of closers.reverse()) await c.close();
      workerConn.disconnect();
      producer.disconnect();
      await stub.close();
    }
  });
});
