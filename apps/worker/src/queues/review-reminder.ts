import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { QueueName, runChannel } from '@agent-studio/contracts';
import { acceptance, Prisma, type PrismaClient } from '@agent-studio/database';

export const REVIEW_REMINDER_SCHEDULER = 'review-reminder-tick';
/** 扫描周期：提醒与超期的粒度为小时/天，每 10 分钟扫描一次足够 */
export const REVIEW_REMINDER_TICK_MS = 10 * 60_000;
const BATCH = 200;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface ReviewReminderOptions {
  remindHours: number;
  escalateDays: number;
  now?: Date;
}

export interface ReviewReminderResult {
  reminded: number;
  escalated: number;
  /** 提交后需要通知的 Run（事件流刷新） */
  runIds: string[];
}

/**
 * 16 DES-003：待验收提醒与超期转人工（PRD §4.4）。
 * - REVIEWING 超过 remindHours：给任务发布者写站内通知（业务键唯一，同一待验收周期只提醒一次），记 reviewRemindedAt；
 * - 超过 escalateDays：建 OVERDUE 处理单（已拒绝待重做的转人工），进入人工处理队列（18）；冻结不变，不自动扣款。
 * 每个任务单独事务、先锁任务行，与用户验收/拒绝串行化；锁后复核状态与待验收开始时间。
 */
export async function reviewReminderTick(
  db: PrismaClient,
  o: ReviewReminderOptions,
): Promise<ReviewReminderResult> {
  const now = o.now ?? new Date();
  const remindBefore = new Date(now.getTime() - o.remindHours * HOUR_MS);
  const escalateBefore = new Date(now.getTime() - o.escalateDays * DAY_MS);
  const out: ReviewReminderResult = { reminded: 0, escalated: 0, runIds: [] };

  // 超期转人工：没有处理单，或处理单仍为 OPEN（已拒绝待重做）
  const overdue = await db.$queryRaw<{ id: string }[]>`
    SELECT j.id FROM jobs j
    WHERE j.status = 'REVIEWING' AND j.reviewing_at <= ${escalateBefore}
      AND NOT EXISTS (SELECT 1 FROM review_cases c
        WHERE c.run_id = j.current_run_id AND c.status <> 'OPEN')
    ORDER BY j.reviewing_at LIMIT ${BATCH}`;
  for (const { id } of overdue) {
    const r = await db.$transaction(async (tx) => {
      const job = await acceptance.lockJob(tx, id);
      if (
        !job ||
        job.status !== 'REVIEWING' ||
        !job.reviewingAt ||
        job.reviewingAt > escalateBefore
      )
        return null;
      if (!(await acceptance.escalateOverdue(tx, job))) return null;
      await notify(tx, job.ownerId, job.id, {
        type: 'review.escalated',
        title: '任务已转人工处理',
        body: `任务待验收已超过 ${o.escalateDays} 天，已转人工处理；冻结积分保持不变，不会自动扣款。`,
        businessKey: `review.escalated:${job.currentRunId}`,
      });
      return job.currentRunId;
    });
    if (r) {
      out.escalated += 1;
      out.runIds.push(r);
    }
  }

  const due = await db.$queryRaw<{ id: string }[]>`
    SELECT j.id FROM jobs j
    WHERE j.status = 'REVIEWING' AND j.reviewing_at <= ${remindBefore}
      AND j.review_reminded_at IS NULL
    ORDER BY j.reviewing_at LIMIT ${BATCH}`;
  for (const { id } of due) {
    const done = await db.$transaction(async (tx) => {
      const job = await acceptance.lockJob(tx, id);
      if (!job || job.status !== 'REVIEWING' || !job.reviewingAt || job.reviewingAt > remindBefore)
        return false;
      const { count } = await tx.job.updateMany({
        where: { id, status: 'REVIEWING', reviewRemindedAt: null },
        data: { reviewRemindedAt: now },
      });
      if (count === 0) return false;
      await notify(tx, job.ownerId, job.id, {
        type: 'review.remind',
        title: '任务成果待验收',
        body: `任务成果已交付超过 ${o.remindHours} 小时，请尽快验收或拒绝。`,
        businessKey: `review.remind:${job.currentRunId}`,
      });
      return true;
    });
    if (done) out.reminded += 1;
  }
  return out;
}

async function notify(
  tx: Prisma.TransactionClient,
  userId: string,
  jobId: string,
  n: { type: string; title: string; body: string; businessKey: string },
) {
  await tx.notification.createMany({
    data: [{ userId, jobId, ...n }],
    skipDuplicates: true,
  });
}

export async function startReviewReminder(
  db: PrismaClient,
  connection: Redis,
  publisher: Redis,
  logger: Logger,
  o: Omit<ReviewReminderOptions, 'now'>,
): Promise<{ name: string; close: () => Promise<unknown> }[]> {
  const queue = new Queue(QueueName.REVIEW_REMINDER, { connection });
  await queue.upsertJobScheduler(
    REVIEW_REMINDER_SCHEDULER,
    { every: REVIEW_REMINDER_TICK_MS },
    { name: 'tick', data: {}, opts: { removeOnComplete: 100, removeOnFail: 100 } },
  );
  const worker = new Worker(
    QueueName.REVIEW_REMINDER,
    async () => {
      const r = await reviewReminderTick(db, o);
      for (const runId of r.runIds) {
        const run = await db.run.findUnique({
          where: { id: runId },
          select: { lastEventSeq: true },
        });
        if (run)
          await publisher.publish(runChannel(runId), String(run.lastEventSeq)).catch(() => 0);
      }
      if (r.reminded || r.escalated) logger.info(r, 'review reminders processed');
    },
    { connection, concurrency: 1 },
  );
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'review-reminder job failed'),
  );
  worker.on('error', (err) => logger.warn({ err: err.message }, 'review-reminder worker error'));
  return [
    { name: 'review-reminder-worker', close: () => worker.close() },
    { name: 'review-reminder-queue', close: () => queue.close() },
  ];
}
