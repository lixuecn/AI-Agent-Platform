import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { normalizeRating, qualityScore, QueueName, RATING_LIMITS } from '@agent-studio/contracts';
import type { PrismaClient } from '@agent-studio/database';
import { agentSuccessRates } from '@agent-studio/service-governance';

export const RATING_ROLLUP_SCHEDULER = 'rating-rollup';
const BATCH = 200;
const DAY_MS = 24 * 60 * 60_000;
/** 热门服务统计窗口（12：近 30 天被验收通过次数） */
const ACCEPTED_WINDOW_DAYS = 30;

/**
 * 16 DES-004 / REQ-006：评分统计（每 10 分钟）。按服务汇总：
 * - 近 90 天计入评分（counted）且可见的评价：平均星级与样本数；
 * - 10 的近 30 天成功率与样本数；
 * - 质量分 = contracts qualityScore（成功率与评分各按样本门槛取值或中性先验）——市场推荐排序使用；
 * - 近 30 天被验收通过（COMPLETED）且该服务在被验收 Run 中有交付的任务数——热门服务使用。
 * 覆盖全部服务（没有数据的写中性值），幂等 upsert，整体一个事务提交。
 */
export async function refreshRatingStats(db: PrismaClient, now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - RATING_LIMITS.windowDays * DAY_MS);
  const acceptedSince = new Date(now.getTime() - ACCEPTED_WINDOW_DAYS * DAY_MS);
  let cursor: string | null = null;
  // 全部服务的写入在一个事务里提交：统计版本（最新刷新时间）变化时，所有服务的排序键已同时更新，
  // 市场按版本作废旧游标（16 CR I-06）。Prisma 的写操作是惰性的，先收集再一次提交。
  const writes: ReturnType<PrismaClient['agentRatingStat']['upsert']>[] = [];
  for (;;) {
    const agents: { id: string }[] = await db.agent.findMany({
      where: cursor ? { id: { gt: cursor } } : {},
      orderBy: { id: 'asc' },
      take: BATCH,
      select: { id: true },
    });
    if (agents.length === 0) break;
    cursor = agents[agents.length - 1]!.id;
    const ids = agents.map((a) => a.id);
    const [ratings, success, accepted] = await Promise.all([
      db.$queryRaw<{ agent_id: string; avg: number; n: number }[]>`
        SELECT agent_id::text, avg(rating)::float8 AS avg, count(*)::int AS n FROM reviews
        WHERE agent_id = ANY(${ids}::uuid[]) AND counted AND status = 'VISIBLE'
          AND created_at >= ${since} AND created_at <= ${now}
        GROUP BY agent_id`,
      agentSuccessRates(db, ids, now.getTime()),
      db.$queryRaw<{ agent_id: string; n: number }[]>`
        SELECT ta.agent_id::text, count(DISTINCT j.id)::int AS n
        FROM jobs j
          JOIN node_runs nr ON nr.run_id = j.current_run_id AND nr.status = 'SUCCEEDED'
          JOIN task_assignments ta ON ta.id = nr.assignment_id
        WHERE j.status = 'COMPLETED' AND j.completed_at >= ${acceptedSince}
          AND j.completed_at <= ${now} AND ta.agent_id = ANY(${ids}::uuid[])
        GROUP BY ta.agent_id`,
    ]);
    const r = new Map(ratings.map((x) => [x.agent_id.toLowerCase(), x]));
    const a = new Map(accepted.map((x) => [x.agent_id.toLowerCase(), x.n]));
    writes.push(
      ...ids.map((id) => {
        const key = id.toLowerCase();
        const rt = r.get(key);
        const sr = success.get(key);
        const quality = qualityScore(
          { value: sr?.value ?? null, samples: sr?.sampleCount ?? 0 },
          { value: rt ? normalizeRating(rt.avg) : null, samples: rt?.n ?? 0 },
          RATING_LIMITS.minSamples,
        ).quality;
        const data = {
          avgRating: rt?.avg ?? null,
          sampleCount: rt?.n ?? 0,
          windowDays: RATING_LIMITS.windowDays,
          successRate: sr?.value ?? null,
          successSamples: sr?.sampleCount ?? 0,
          quality,
          accepted30d: a.get(key) ?? 0,
          refreshedAt: now,
        };
        return db.agentRatingStat.upsert({
          where: { agentId: id },
          create: { agentId: id, ...data },
          update: data,
        });
      }),
    );
    if (agents.length < BATCH) break;
  }
  if (writes.length) await db.$transaction(writes);
  return writes.length;
}

export async function startRatingRollup(
  db: PrismaClient,
  connection: Redis,
  logger: Logger,
): Promise<{ name: string; close: () => Promise<unknown> }[]> {
  const queue = new Queue(QueueName.RATING_ROLLUP, { connection });
  await queue.upsertJobScheduler(
    RATING_ROLLUP_SCHEDULER,
    { every: RATING_LIMITS.refreshMs },
    { name: 'rollup', data: {}, opts: { removeOnComplete: 100, removeOnFail: 100 } },
  );
  const worker = new Worker(
    QueueName.RATING_ROLLUP,
    async () => {
      const n = await refreshRatingStats(db);
      logger.debug({ agents: n }, 'rating stats refreshed');
    },
    { connection, concurrency: 1 },
  );
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'rating-rollup job failed'),
  );
  worker.on('error', (err) => logger.warn({ err: err.message }, 'rating-rollup worker error'));
  return [
    { name: 'rating-rollup-worker', close: () => worker.close() },
    { name: 'rating-rollup-queue', close: () => queue.close() },
  ];
}
