import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, resetDatabase, runs } from '@agent-studio/database';
import type { ExecDeps } from '../src/execution/deps';
import { dispatchNode } from '../src/execution/dispatch';
import { pruneRunEvents } from '../src/queues/events-retention';
import { acceptJob, makeDeps, publishAgent, startStub, syncOk } from './exec-fixtures';

const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
let stub: Awaited<ReturnType<typeof startStub>>;
let deps: ExecDeps;
beforeAll(async () => {
  stub = await startStub();
  deps = makeDeps(db, mkdtempSync(path.join(os.tmpdir(), 'worker-retention-')));
});
afterAll(async () => {
  await stub.close();
  await db.$disconnect();
});
beforeEach(() => resetDatabase(db));

const DAY = 24 * 60 * 60_000;
const eventCount = (runId: string) => db.runEvent.count({ where: { runId } });

/** 失败结束的 Run，终态时间设为 daysAgo 天前 */
async function failedRun(daysAgo: number) {
  const a = await publishAgent(db, stub.base);
  const ids = await acceptJob(db, a);
  await db.$transaction(async (tx) => {
    const run = (await runs.lockRun(tx, ids.runId))!;
    await runs.failRun(tx, run, { errorCode: 'X', message: '失败' });
  });
  await backdate(ids.runId, daysAgo);
  return ids;
}
const backdate = (runId: string, daysAgo: number) =>
  db.run.update({
    where: { id: runId },
    data: { finishedAt: new Date(Date.now() - daysAgo * DAY) },
  });

describe('14 REQ-006 事件保留', () => {
  it('终态超过 30 天的 Run 事件被分批清理；30 天内、未结束的任务不受影响；Run 与费用保留', async () => {
    const old = await failedRun(31);
    const recent = await failedRun(29);
    // 成功但仍待验收（任务当前 Run、任务未结束）：即使超过 30 天也不清理
    const a = await publishAgent(db, stub.base);
    const reviewing = await acceptJob(db, a);
    stub.set((req) => syncOk(req));
    expect(await dispatchNode(deps, reviewing.nodeRunId)).toBe('succeeded');
    await backdate(reviewing.runId, 40);

    const oldCount = await eventCount(old.runId);
    expect(oldCount).toBeGreaterThan(2);
    const recentCount = await eventCount(recent.runId);
    const reviewingCount = await eventCount(reviewing.runId);

    // 每批 2 条：分多批删完
    expect(await pruneRunEvents(db, { batch: 2 })).toBe(oldCount);
    expect(await eventCount(old.runId)).toBe(0);
    expect(await eventCount(recent.runId)).toBe(recentCount);
    expect(await eventCount(reviewing.runId)).toBe(reviewingCount);
    // Run、节点、冻结与序号保留（快照仍可获取）
    const run = await db.run.findUniqueOrThrow({
      where: { id: old.runId },
      include: { nodeRuns: true, hold: true },
    });
    expect(run.lastEventSeq).toBe(oldCount);
    expect(run.nodeRuns).toHaveLength(1);
    expect(run.hold.status).toBe('RELEASED');
    expect(await pruneRunEvents(db)).toBe(0);
  });

  it('事件仍是追加式：清理事务之外的删除、任何修改都被数据库拒绝；清理标记也不能删 30 天内的事件', async () => {
    const recent = await failedRun(1);
    await expect(
      db.$executeRaw`DELETE FROM run_events WHERE run_id = ${recent.runId}::uuid`,
    ).rejects.toThrow(/append-only/);
    await expect(
      db.$executeRaw`UPDATE run_events SET type = 'x' WHERE run_id = ${recent.runId}::uuid`,
    ).rejects.toThrow(/append-only/);
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.run_events_retention', 'on', true)`;
        await tx.$executeRaw`DELETE FROM run_events WHERE run_id = ${recent.runId}::uuid`;
      }),
    ).rejects.toThrow(/append-only/);
    const old = await failedRun(31);
    await expect(
      db.$executeRaw`DELETE FROM run_events WHERE run_id = ${old.runId}::uuid`,
    ).rejects.toThrow(/append-only/);
  });

  it('CR I-05：任务当前 Run 处于待验收（任务未结束）时，即使终态超过 30 天且开启清理标记，数据库也拒绝删除', async () => {
    const a = await publishAgent(db, stub.base);
    const reviewing = await acceptJob(db, a);
    stub.set((req) => syncOk(req));
    expect(await dispatchNode(deps, reviewing.nodeRunId)).toBe('succeeded');
    await backdate(reviewing.runId, 40);
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.run_events_retention', 'on', true)`;
        await tx.$executeRaw`DELETE FROM run_events WHERE run_id = ${reviewing.runId}::uuid`;
      }),
    ).rejects.toThrow(/append-only/);
  });
});
