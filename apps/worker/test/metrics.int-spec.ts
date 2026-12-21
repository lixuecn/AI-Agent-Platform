import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient, resetDatabase } from '@agent-studio/database';
import {
  agentQuality,
  agentSuccessRates,
  metricsHourly,
  metricsSummary,
  pruneMetrics,
  rollupMetrics,
} from '@agent-studio/service-governance';
import { acceptJob, publishAgent } from './exec-fixtures';

/** 10 TASK-003：调用指标回算与质量统计（数据直接写库，不经过真实调用）。 */
const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
afterAll(() => db.$disconnect());
beforeEach(() => resetDatabase(db));

type Agent = Awaited<ReturnType<typeof publishAgent>>;
type Status = 'PREPARED' | 'SENT' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'CANCELLED';

const HOUR = 3600_000;
const DAY = 86_400_000;
/** 若干小时前的整点（数据放在过去的完整小时里，避免整点附近运行时晚于当前时间） */
const hourStart = (offsetHours = 0) =>
  new Date(Math.floor(Date.now() / HOUR) * HOUR - offsetHours * HOUR);
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

/** 一个已受理的任务 + 一条指定状态的调用：派发于 at，耗时 durMs，首次外发比 Run 受理晚 waitMs。 */
async function invocation(
  d: PrismaClient,
  a: Agent,
  o: {
    status: Status;
    at: Date;
    durMs?: number;
    waitMs?: number;
    errorCode?: string;
    /** 用户请求取消的时刻（相对 at） */
    cancelAfterMs?: number;
    updatedAt?: Date;
  },
) {
  const { runId, nodeRunId } = await acceptJob(d, a);
  await d.run.update({
    where: { id: runId },
    data: {
      createdAt: o.at,
      cancelRequestedAt: o.cancelAfterMs === undefined ? null : plus(o.at, o.cancelAfterMs),
    },
  });
  const sent = o.status !== 'PREPARED';
  const finished = !['PREPARED', 'SENT'].includes(o.status);
  return d.agentInvocation.create({
    data: {
      nodeRunId,
      agentId: a.agentId,
      agentVersionId: a.versionId,
      idempotencyKey: randomUUID(),
      inputDigest: 'x',
      status: o.status,
      attemptCount: sent ? 1 : 0,
      deadline: plus(o.at, 60_000),
      errorCode: o.errorCode ?? null,
      createdAt: o.at,
      finishedAt: finished ? plus(o.at, o.durMs ?? 100) : null,
      ...(o.updatedAt ? { updatedAt: o.updatedAt } : {}),
      ...(sent
        ? {
            attempts: {
              create: {
                attemptNo: 1,
                requestId: randomUUID(),
                startedAt: plus(o.at, o.waitMs ?? 0),
              },
            },
          }
        : {}),
    },
  });
}

describe('10 REQ-003 调用指标', () => {
  it('4 成功、1 失败、1 取消：成功率 4/5；结果不明单列不进分母；未外发不计；进行中单列（AT-17）', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const t = plus(hourStart(1), 60_000);
    for (const [i, dur] of [1000, 2000, 3000, 4000].entries())
      await invocation(db, a, { status: 'SUCCEEDED', at: t, durMs: dur, waitMs: (i + 1) * 100 });
    await invocation(db, a, { status: 'FAILED', at: t, errorCode: 'AGENT_HTTP_ERROR' });
    await invocation(db, a, { status: 'CANCELLED', at: t });
    await invocation(db, a, { status: 'UNKNOWN', at: t });
    await invocation(db, a, { status: 'SENT', at: t });
    await invocation(db, a, { status: 'PREPARED', at: t });

    const s = await metricsSummary(db, a.agentId, hourStart(1), new Date());
    expect(s).toMatchObject({
      total: 8,
      succeeded: 4,
      failed: 1,
      timedOut: 0,
      unknown: 1,
      cancelled: 1,
      inFlight: 1,
      successRate: { value: 0.8, sampleCount: 5, trusted: true },
      // 只统计成功调用：1000/2000/3000/4000
      p50Ms: 2500,
      p95Ms: 3850,
    });
    // 队列等待：已外发 8 个调用的 0,0,0,0,100,200,300,400，p95 = 300 + 0.65 × 100
    expect(s.queueWaitP95Ms).toBe(365);

    // 首次回算（无水位）补算全部窗口；重复回算结果相同，只有一行
    expect(await rollupMetrics(db)).toBe(1);
    await rollupMetrics(db);
    expect(await db.agentMetric.count()).toBe(1);
    const hourly = await metricsHourly(db, a.agentId, hourStart(1), hourStart(0));
    expect(hourly).toEqual([
      expect.objectContaining({
        windowStart: hourStart(1).toISOString(),
        windowEnd: hourStart(0).toISOString(),
        partial: false,
        total: 8,
        succeeded: 4,
        failed: 1,
        unknown: 1,
        cancelled: 1,
        successRate: { value: 0.8, sampleCount: 5, trusted: true },
        p50Ms: 2500,
      }),
    ]);

    const q = await agentQuality(db, [a.agentId, randomUUID()]);
    expect(q.get(a.agentId)).toEqual({
      successRate: { value: 0.8, sampleCount: 5, trusted: true },
      p50Ms: 2500,
    });
    expect([...q.values()][1]).toEqual({
      successRate: { value: null, sampleCount: 0, trusted: false },
      p50Ms: null,
    });
  });

  it('CR G2-01：数小时后才核对出结果的调用、回算停机期间的调用都会补算；超时计入分母', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const old = plus(hourStart(6), 60_000);
    const pending = await invocation(db, a, { status: 'UNKNOWN', at: old });
    await invocation(db, a, { status: 'FAILED', at: old, errorCode: 'AGENT_TIMEOUT' });
    await rollupMetrics(db);
    const read = async (h: number) =>
      (await metricsHourly(db, a.agentId, hourStart(h), hourStart(h - 1)))[0];
    expect(await read(6)).toMatchObject({ total: 2, unknown: 1, timedOut: 1, partial: false });

    // 6 小时后人工核对为成功：updated_at 推进，下一次回算重算 6 小时前的窗口
    await db.agentInvocation.update({ where: { id: pending.id }, data: { status: 'SUCCEEDED' } });
    await rollupMetrics(db);
    expect(await read(6)).toMatchObject({
      total: 2,
      succeeded: 1,
      unknown: 0,
      timedOut: 1,
      successRate: { value: 0.5, sampleCount: 2, trusted: false },
    });

    // 回算停机 5 小时：水位停在 5 小时前，期间写入的 4 小时前的调用在恢复后补算
    await db.metricsRollupState.update({
      where: { id: 'agent_metrics' },
      data: { watermark: hourStart(5) },
    });
    const gap = plus(hourStart(4), 60_000);
    await invocation(db, a, { status: 'SUCCEEDED', at: gap, updatedAt: plus(gap, 1000) });
    expect(await read(4)).toBeUndefined();
    await rollupMetrics(db);
    expect(await read(4)).toMatchObject({ total: 1, succeeded: 1, partial: false });
  });

  it('CR G2-02：用户请求取消后才结束的调用（外部成功或失败）按用户取消统计，不进分母', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const t = plus(hourStart(1), 60_000);
    for (let i = 0; i < 4; i += 1) await invocation(db, a, { status: 'SUCCEEDED', at: t });
    // 执行中取消，随后外部返回失败 / 成功
    await invocation(db, a, { status: 'FAILED', at: t, durMs: 500, cancelAfterMs: 100 });
    await invocation(db, a, { status: 'SUCCEEDED', at: t, durMs: 500, cancelAfterMs: 100 });
    // 结束之后才请求取消（如已进入验收）：按真实结果统计
    await invocation(db, a, { status: 'FAILED', at: t, durMs: 100, cancelAfterMs: 500 });

    const s = await metricsSummary(db, a.agentId, hourStart(1), new Date());
    expect(s).toMatchObject({
      total: 7,
      succeeded: 4,
      failed: 1,
      cancelled: 2,
      successRate: { value: 0.8, sampleCount: 5 },
    });
    await rollupMetrics(db);
    const [h] = await metricsHourly(db, a.agentId, hourStart(1), hourStart(0));
    expect(h).toMatchObject({ succeeded: 4, failed: 1, cancelled: 2 });
    expect((await agentSuccessRates(db, [a.agentId])).get(a.agentId)).toEqual({
      value: 0.8,
      sampleCount: 5,
      trusted: true,
    });
  });

  it('CR G2-05：两个连接同时回算互斥执行，结果正确，水位只有一行', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    for (let i = 0; i < 3; i += 1)
      await invocation(db, a, { status: 'SUCCEEDED', at: plus(hourStart(3), i * HOUR + 60_000) });
    const other = createPrismaClient(process.env.DATABASE_URL_TEST!);
    try {
      const results = await Promise.all([rollupMetrics(db), rollupMetrics(other)]);
      // 先拿到锁的一方写入 3 个窗口；另一方在其提交后执行，变化仍在重叠范围内，重算结果相同
      expect(results).toEqual([3, 3]);
    } finally {
      await other.$disconnect();
    }
    const rows = await db.agentMetric.findMany({ orderBy: { windowStart: 'asc' } });
    expect(rows.map((r) => r.succeeded)).toEqual([1, 1, 1]);
    expect(await db.metricsRollupState.count()).toBe(1);
  });

  it('CR G2-03/G2-07：小时指标严格限定在查询范围内，首尾不足一小时的部分实时计算并标记；带样本不足标记', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const h3 = hourStart(3);
    const h2 = hourStart(2);
    const h1 = hourStart(1);
    await invocation(db, a, { status: 'SUCCEEDED', at: plus(h3, 10 * 60_000) }); // 范围外
    await invocation(db, a, { status: 'SUCCEEDED', at: plus(h3, 40 * 60_000) }); // 首段
    await invocation(db, a, { status: 'FAILED', at: plus(h2, 5 * 60_000) }); // 完整小时
    await invocation(db, a, { status: 'SUCCEEDED', at: plus(h1, 10 * 60_000) }); // 尾段
    await invocation(db, a, { status: 'SUCCEEDED', at: plus(h1, 30 * 60_000) }); // 范围外
    await rollupMetrics(db);

    const from = plus(h3, 30 * 60_000);
    const to = plus(h1, 20 * 60_000);
    const hourly = await metricsHourly(db, a.agentId, from, to);
    expect(hourly.map((h) => [h.windowStart, h.windowEnd, h.partial, h.total])).toEqual([
      [h1.toISOString(), to.toISOString(), true, 1],
      [h2.toISOString(), h1.toISOString(), false, 1],
      [from.toISOString(), h2.toISOString(), true, 1],
    ]);
    const summary = await metricsSummary(db, a.agentId, from, to);
    expect(hourly.reduce((n, h) => n + h.total, 0)).toBe(summary.total);

    // 同一小时内的查询只返回一段；小时成功率带样本数与不可信标记
    const same = await metricsHourly(db, a.agentId, plus(h3, 35 * 60_000), plus(h3, 45 * 60_000));
    expect(same).toEqual([expect.objectContaining({ partial: true, total: 1 })]);
    expect(same[0]!.successRate).toEqual({ value: 1, sampleCount: 1, trusted: false });
  });

  it('CR G2-04：质量统计窗口精确为最近 30 天（首个不完整小时实时计算）；超过保留期的窗口被清理', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    // 固定 now 在某小时的第 50 分钟，30 天窗口起点落在小时中间
    const now = plus(hourStart(3), 50 * 60_000).getTime();
    const since = now - 30 * DAY;
    await invocation(db, a, { status: 'FAILED', at: new Date(since - 10 * 60_000) }); // 窗口外、同一小时
    await invocation(db, a, { status: 'FAILED', at: new Date(since + 5 * 60_000) }); // 首个不完整小时
    for (let i = 0; i < 4; i += 1)
      await invocation(db, a, { status: 'SUCCEEDED', at: new Date(now - HOUR), durMs: 800 });
    // 截止时刻之后、同一小时内的调用：已被回算进该小时窗口，但不计入（第 2 轮 G2-04 遗留）
    await invocation(db, a, { status: 'FAILED', at: new Date(now + 5 * 60_000) });
    await rollupMetrics(db);

    const q = (await agentQuality(db, [a.agentId], now)).get(a.agentId)!;
    expect(q).toEqual({ successRate: { value: 0.8, sampleCount: 5, trusted: true }, p50Ms: 800 });
    // 窗口后移 10 分钟：起点附近的两个失败都移出，截止前 5 分钟的失败进入
    const later = (await agentQuality(db, [a.agentId], now + 10 * 60_000)).get(a.agentId)!;
    expect(later.successRate).toEqual({ value: 0.8, sampleCount: 5, trusted: true });
    // 窗口后移 1 分钟：起点附近两个失败中只有首段那一个仍在，截止之后的失败仍不计入
    const minute = (await agentQuality(db, [a.agentId], now + 60_000)).get(a.agentId)!;
    expect(minute.successRate).toEqual({ value: 0.8, sampleCount: 5, trusted: true });

    // 保留 90 天：现有窗口都在保留期内；60 天后清理 30 天前的窗口
    expect(await pruneMetrics(db)).toBe(0);
    expect(await pruneMetrics(db, Date.now() + 60 * DAY + 2 * HOUR)).toBe(1);
  });
});
