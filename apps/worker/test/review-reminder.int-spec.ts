import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  acceptance,
  createPrismaClient,
  type PrismaClient,
  pricing,
  resetDatabase,
  runs,
} from '@agent-studio/database';
import { refreshRatingStats } from '../src/queues/rating-rollup';
import { reviewReminderTick } from '../src/queues/review-reminder';
import { reconcileJob } from '../src/queues/settlement';
import { acceptJob, publishAgent } from './exec-fixtures';

/** 16 TASK-004 / TASK-005：待验收提醒与超期转人工、评分统计、验收后对账（数据直接写库）。 */
const db: PrismaClient = createPrismaClient(process.env.DATABASE_URL_TEST!);
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDatabase(db);
  await pricing.ensureDefaultFeeRule(db);
});

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const OPTS = { remindHours: 72, escalateDays: 14 };

type Agent = Awaited<ReturnType<typeof publishAgent>>;

/** 执行成功、进入待验收的任务；reviewingAt 回拨 agoMs */
async function reviewing(a: Agent, agoMs: number, ownerId?: string) {
  const j = await acceptJob(db, a, ownerId ? { ownerId } : {});
  await db.$transaction(async (tx) => {
    const run = (await runs.lockRun(tx, j.runId))!;
    await runs.transition(tx, 'run', j.runId, 'RUNNING');
    await runs.transition(tx, 'job', j.jobId, 'RUNNING');
    await runs.transition(tx, 'nodeRun', j.nodeRunId, 'RUNNING');
    await runs.transition(tx, 'nodeRun', j.nodeRunId, 'SUCCEEDED', { finishedAt: new Date() });
    await runs.succeedRun(tx, run);
  });
  await db.job.update({
    where: { id: j.jobId },
    data: { reviewingAt: new Date(Date.now() - agoMs) },
  });
  return j;
}

describe('16 REQ-004 待验收提醒与超期', () => {
  it('超过 72 小时提醒一次（业务键去重）；未到时间不提醒', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const due = await reviewing(a, 73 * HOUR);
    const fresh = await reviewing(a, 10 * HOUR);
    const r = await reviewReminderTick(db, OPTS);
    expect(r).toMatchObject({ reminded: 1, escalated: 0 });
    const notes = await db.notification.findMany();
    expect(notes).toEqual([
      expect.objectContaining({ userId: due.ownerId, jobId: due.jobId, type: 'review.remind' }),
    ]);
    expect(
      (await db.job.findUniqueOrThrow({ where: { id: due.jobId } })).reviewRemindedAt,
    ).not.toBeNull();
    expect(
      (await db.job.findUniqueOrThrow({ where: { id: fresh.jobId } })).reviewRemindedAt,
    ).toBeNull();
    expect((await reviewReminderTick(db, OPTS)).reminded).toBe(0);
    expect(await db.notification.count()).toBe(1);
  });

  it('超过 14 天转人工：生成 OVERDUE 处理单（MANUAL），冻结不变、不扣款；已拒绝待重做的转人工；只处理一次', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const overdue = await reviewing(a, 15 * DAY);
    const rejected = await reviewing(a, 15 * DAY);
    await db.$transaction(async (tx) => {
      const job = (await acceptance.lockJob(tx, rejected.jobId))!;
      await acceptance.rejectReview(tx, job, {
        reason: '成果与需求不符，需要重做',
        expectation: null,
        maxRedo: 2,
      });
    });
    const r = await reviewReminderTick(db, OPTS);
    expect(r.escalated).toBe(2);
    const c1 = await db.reviewCase.findUniqueOrThrow({ where: { runId: overdue.runId } });
    expect(c1).toMatchObject({ kind: 'OVERDUE', status: 'MANUAL' });
    expect(c1.escalatedAt).not.toBeNull();
    const c2 = await db.reviewCase.findUniqueOrThrow({ where: { runId: rejected.runId } });
    expect(c2).toMatchObject({ kind: 'REJECTED', status: 'MANUAL' });
    for (const j of [overdue, rejected]) {
      expect((await db.creditHold.findUniqueOrThrow({ where: { id: j.holdId } })).status).toBe(
        'HELD',
      );
      expect((await db.job.findUniqueOrThrow({ where: { id: j.jobId } })).status).toBe('REVIEWING');
    }
    expect(await db.notification.count({ where: { type: 'review.escalated' } })).toBe(2);
    // 同时超过提醒时间：也提醒
    expect(await db.notification.count({ where: { type: 'review.remind' } })).toBe(2);
    const again = await reviewReminderTick(db, OPTS);
    expect(again).toMatchObject({ reminded: 0, escalated: 0 });
    expect(await acceptance.manualQueue(db)).toHaveLength(2);
  });
});

describe('16 CR I-04 迁移回填 reviewing_at', () => {
  it('16 之前已待验收（reviewing_at 为空）的任务按当前 Run 结束时间回填，随后能被提醒与转人工', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const j = await reviewing(a, HOUR);
    const finishedAt = new Date(Date.now() - 20 * DAY);
    await db.run.update({ where: { id: j.runId }, data: { finishedAt } });
    await db.job.update({ where: { id: j.jobId }, data: { reviewingAt: null } });
    expect(await reviewReminderTick(db, OPTS)).toMatchObject({ reminded: 0, escalated: 0 });

    const sql = readFileSync(
      fileURLToPath(
        new URL(
          '../../../packages/database/prisma/migrations/20261226090000_backfill_reviewing_at/migration.sql',
          import.meta.url,
        ),
      ),
      'utf8',
    );
    for (const stmt of sql
      .split(';')
      .map((x) => x.replace(/--.*$/gm, '').trim())
      .filter(Boolean))
      await db.$executeRawUnsafe(stmt);
    expect(
      (await db.job.findUniqueOrThrow({ where: { id: j.jobId } })).reviewingAt?.getTime(),
    ).toBe(finishedAt.getTime());
    expect(await reviewReminderTick(db, OPTS)).toMatchObject({ reminded: 1, escalated: 1 });
  });
});

describe('16 REQ-006 评分统计', () => {
  it('近 90 天计入评分且可见的评价：平均星级与样本数；质量分与近 30 天验收通过次数；无数据的服务写中性值', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9');
    const idle = await publishAgent(db, 'http://127.0.0.1:9');
    const jobs = [];
    for (let i = 0; i < 6; i += 1) jobs.push(await reviewing(a, HOUR));
    // 前 3 个任务验收通过（近 30 天 3 次）
    for (const j of jobs.slice(0, 3))
      await db.$transaction(async (tx) => {
        const job = (await acceptance.lockJob(tx, j.jobId))!;
        await acceptance.settleReview(tx, job, { caseStatus: 'ACCEPTED' });
      });
    const reviewer = await db.user.create({
      data: { email: `r-${Date.now()}@example.com`, passwordHash: 'x', nickname: '评价人' },
    });
    const add = (jobId: string, rating: number, o: Record<string, unknown> = {}) =>
      db.agentReview.create({
        data: { jobId, agentId: a.agentId, reviewerId: reviewer.id, rating, ...o },
      });
    await add(jobs[0]!.jobId, 5);
    await add(jobs[1]!.jobId, 4);
    await add(jobs[2]!.jobId, 3);
    await add(jobs[3]!.jobId, 1, { counted: false });
    await add(jobs[4]!.jobId, 1, { status: 'HIDDEN' });
    await add(jobs[5]!.jobId, 1, { createdAt: new Date(Date.now() - 91 * DAY) });

    const now = new Date();
    expect(await refreshRatingStats(db, now)).toBe(2);
    const s = await db.agentRatingStat.findUniqueOrThrow({ where: { agentId: a.agentId } });
    expect(s).toMatchObject({
      avgRating: 4,
      sampleCount: 3,
      windowDays: 90,
      accepted30d: 3,
      successSamples: 0,
      successRate: null,
    });
    // 评分可信（3 条）：(4 − 1) / 4 = 0.75；成功率无样本取 0.5 → (0.5 + 0.75) / 2
    expect(s.quality).toBeCloseTo(0.625, 6);
    expect(s.refreshedAt.getTime()).toBe(now.getTime());
    expect(
      await db.agentRatingStat.findUniqueOrThrow({ where: { agentId: idle.agentId } }),
    ).toMatchObject({ avgRating: null, sampleCount: 0, quality: 0.5, accepted30d: 0 });

    // 幂等刷新：评价被隐藏后样本下降到不可信，质量回到中性
    await db.agentReview.updateMany({ where: { rating: 3 }, data: { status: 'HIDDEN' } });
    await refreshRatingStats(db);
    const s2 = await db.agentRatingStat.findUniqueOrThrow({ where: { agentId: a.agentId } });
    expect(s2).toMatchObject({ avgRating: 4.5, sampleCount: 2 });
    expect(s2.quality).toBe(0.5);
    expect(await db.agentRatingStat.count()).toBe(2);
  });
});

describe('16 TASK-001.01 验收后对账（settlement 队列）', () => {
  it('正常验收后对账无差异，不写告警', async () => {
    const a = await publishAgent(db, 'http://127.0.0.1:9', { credits: 100 });
    const j = await reviewing(a, HOUR);
    await db.$transaction(async (tx) => {
      const job = (await acceptance.lockJob(tx, j.jobId))!;
      await acceptance.settleReview(tx, job, { caseStatus: 'ACCEPTED' });
    });
    expect(await reconcileJob(db, j.jobId)).toBe(0);
    expect(await db.reconcileAlert.count()).toBe(0);
  });
});
