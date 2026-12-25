import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { type Job, Queue } from 'bullmq';
import {
  AGENT_HEALTH_STATUSES,
  AGENT_STATUSES,
  type AdminStats,
  type AgentHealthStatus,
  type AgentStatus,
  CONSUMER_JOB_BUCKETS,
  type ConsumerJobBucket,
  type ConsumerStats,
  DASHBOARD_DEFAULT_RANGE_DAYS,
  DASHBOARD_RECENT_ARTIFACTS,
  DASHBOARD_VIEW_ROLES,
  type DashboardRange,
  type DashboardStats,
  type DashboardStatsQuery,
  type DeveloperStats,
  ErrorCode,
  type QueueBacklog,
  QueueName,
  type RunStatus,
} from '@agent-studio/contracts';
import { developerMetricsSummary, platformOutcomeCounts } from '@agent-studio/service-governance';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RedisService } from '../infra/redis.service.js';

const DAY_MS = 86_400_000;
const QUEUE_TIMEOUT_MS = 2_000;
/** 事件流查找任务进入等待的事件：每页条数与页数上限（超出或超时按退回值估计） */
const EVENT_SCAN_PAGE = 1_000;
const EVENT_SCAN_PAGES = 10;
/** 工作进程与 Redis 的时钟偏差容限：processedOn 取自工作进程，事件流 ID 取自 Redis */
const CLOCK_SKEW_MS = 5_000;
/** 优先级等待最多比较的候选数（本项目未使用优先级，常规只有每种优先级一个） */
const PRIORITY_CANDIDATES = 200;
/** 普通等待从消费端检查的任务数上限（失锁恢复的任务插在消费端，见 fifoCandidates） */
const FIFO_HEAD_SCAN = 50;
/**
 * 优先级等待集合中各优先级的候选（分数 = 优先级 × 2^32 + 入队计数）：每个优先级取计数部分为 0 的任务
 * （限流退回、改优先级时直接插到该优先级队首，最多 50 个）与计数大于 0 的第一个（常规入队中最早进入的）。
 * 返回任务 ID 列表；候选达到 ARGV[1] 个即停（超出时只比较已取到的候选，CR A10），优先级最多检查 1024 种
 * （BullMQ 允许 2^21 种，本项目未使用优先级）
 */
const PRIORITY_HEADS_LUA = `
local out = {}
local min = '-inf'
local span = 4294967296
local cap = tonumber(ARGV[1])
for i = 1, 1024 do
  if #out >= cap then break end
  local r = redis.call('ZRANGEBYSCORE', KEYS[1], min, '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
  if #r == 0 then break end
  local base = math.floor(tonumber(r[2]) / span) * span
  for _, id in ipairs(redis.call('ZRANGEBYSCORE', KEYS[1], base, base, 'LIMIT', 0, math.min(50, cap - #out))) do
    out[#out + 1] = id
  end
  if #out >= cap then break end
  local first = redis.call('ZRANGEBYSCORE', KEYS[1], string.format('(%.0f', base),
    string.format('(%.0f', base + span), 'LIMIT', 0, 1)
  if #first > 0 then out[#out + 1] = first[1] end
  min = base + span
end
return out`;
/** 统计积压的队列：全部业务队列（冒烟队列除外） */
const BACKLOG_QUEUES = Object.values(QueueName).filter((q) => q !== QueueName.SYSTEM_SMOKE);
/** 活动 Run：未结束且平台仍在推进（结果待核对计入“未知结果”，不算活动） */
const ACTIVE_RUN_STATUSES: RunStatus[] = [
  'QUEUED',
  'RUNNING',
  'WAITING_EXTERNAL',
  'RETRY_WAIT',
  'CANCEL_REQUESTED',
];

const zeros = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/**
 * 工作台统计（17 DES-001）：三个视图都是对真实记录的聚合，口径复用定义方（10 调用指标、11 奖励、
 * 13 任务状态、16 对账告警），卡片跳转到的明细列表按同样条件可核对。角色隔离在这里按 view 判定。
 */
@Injectable()
export class DashboardService implements OnModuleDestroy {
  private readonly logger = new Logger(DashboardService.name);
  private queues: Queue[] | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async onModuleDestroy() {
    await Promise.all((this.queues ?? []).map((q) => q.close()));
  }

  async stats(user: AuthUser, q: DashboardStatsQuery): Promise<DashboardStats> {
    const need = DASHBOARD_VIEW_ROLES[q.view];
    if (need && !need.some((r) => user.roles.includes(r)))
      throw new AppException(ErrorCode.FORBIDDEN, '没有查看该视图的权限');
    const range = rangeOf(q);
    if (q.view === 'consumer') return this.consumer(user.id, range);
    if (q.view === 'developer') return this.developer(user.id, range);
    return this.admin(range);
  }

  // ───────────── 消费者 ─────────────

  private async consumer(userId: string, range: DashboardRange): Promise<ConsumerStats> {
    const from = new Date(range.from);
    const to = new Date(range.to);
    const inRange = { ownerId: userId, createdAt: { gte: from, lte: to } };
    const [byStatus, waiting, pendingReview, account, settled, artifacts] = await Promise.all([
      this.db.job.groupBy({ by: ['status'], where: inRange, _count: { _all: true } }),
      this.db.job.count({
        where: { ...inRange, status: 'RUNNING', currentRun: { status: 'WAITING_EXTERNAL' } },
      }),
      this.db.job.count({ where: { ownerId: userId, status: 'REVIEWING' } }),
      this.db.creditAccount.findUnique({ where: { userId } }),
      // 结算消费：与积分账户“累计消费”同一口径（03 credits.service：−Σ SETTLE.delta_held），只加日期范围
      this.db.creditLedger.aggregate({
        where: { userId, type: 'SETTLE', createdAt: { gte: from, lte: to } },
        _sum: { deltaHeld: true },
      }),
      this.db.artifact.findMany({
        where: { ownerId: userId, scanStatus: 'CLEAN', storageKey: { not: null } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: DASHBOARD_RECENT_ARTIFACTS,
        select: {
          id: true,
          name: true,
          declaredType: true,
          mimeType: true,
          createdAt: true,
          run: { select: { job: { select: { id: true, title: true } } } },
        },
      }),
    ]);
    const byBucket = zeros<ConsumerJobBucket>(CONSUMER_JOB_BUCKETS);
    let total = 0;
    for (const g of byStatus) {
      byBucket[g.status] = g._count._all;
      total += g._count._all;
    }
    byBucket.WAITING_EXTERNAL = waiting;
    return {
      view: 'consumer',
      range,
      jobs: { total, byBucket },
      pendingReview,
      credits: {
        available: account?.available ?? 0,
        held: account?.held ?? 0,
        settled: -(settled._sum.deltaHeld ?? 0),
      },
      recentArtifacts: artifacts.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.declaredType,
        mimeType: a.mimeType,
        jobId: a.run.job.id,
        jobTitle: a.run.job.title,
        createdAt: a.createdAt.toISOString(),
      })),
    };
  }

  // ───────────── 开发者 ─────────────

  private async developer(developerId: string, range: DashboardRange): Promise<DeveloperStats> {
    const from = new Date(range.from);
    const to = new Date(range.to);
    const [byStatus, health, metrics, account, granted] = await Promise.all([
      this.db.agent.groupBy({ by: ['status'], where: { developerId }, _count: { _all: true } }),
      this.db.agent.findMany({
        where: { developerId, status: 'PUBLISHED' },
        select: { healthState: { select: { status: true } } },
      }),
      developerMetricsSummary(this.db, developerId, from, to),
      this.db.developerRewardAccount.findUnique({ where: { developerId } }),
      this.db.developerRewardLedger.aggregate({
        where: { developerId, type: 'GRANT', createdAt: { gte: from, lte: to } },
        _sum: { rewardPoints: true },
      }),
    ]);
    const agents = zeros<AgentStatus>(AGENT_STATUSES);
    let total = 0;
    for (const g of byStatus) {
      agents[g.status] = g._count._all;
      total += g._count._all;
    }
    const byHealth = zeros<AgentHealthStatus>(AGENT_HEALTH_STATUSES);
    for (const a of health) byHealth[a.healthState?.status ?? 'UNKNOWN'] += 1;
    return {
      view: 'developer',
      range,
      agents: { total, byStatus: agents },
      health: { published: health.length, byHealth },
      invocations: metrics,
      rewards: {
        balance: Number(account?.balance ?? 0),
        granted: granted._sum.rewardPoints ?? 0,
      },
    };
  }

  // ───────────── 管理员 ─────────────

  private async admin(range: DashboardRange): Promise<AdminStats> {
    const from = new Date(range.from);
    const to = new Date(range.to);
    const [queues, activeRuns, published, healthy, outcomes, reconcileAlerts] = await Promise.all([
      this.backlog(),
      this.db.run.count({ where: { status: { in: ACTIVE_RUN_STATUSES } } }),
      this.db.agent.count({ where: { status: 'PUBLISHED' } }),
      this.db.agent.count({ where: { status: 'PUBLISHED', healthState: { status: 'HEALTHY' } } }),
      platformOutcomeCounts(this.db, from, to),
      this.db.reconcileAlert.count({ where: { createdAt: { gte: from, lte: to } } }),
    ]);
    return {
      view: 'admin',
      range,
      queues,
      activeRuns,
      availability: { healthy, published, value: published > 0 ? healthy / published : null },
      outcomes,
      reconcileAlerts,
    };
  }

  /**
   * 各队列等待数与最老等待时间；Redis 未就绪或超时返回 null，不影响其他数字。
   * 也供 19 指标端点使用（studio_queue_*）：等待时长按实际进入等待的时刻计算，计划延迟不计入（19 CR B-I03）
   */
  async backlog(): Promise<QueueBacklog[] | null> {
    if (this.redis.queueConnection.status !== 'ready') return null;
    const now = Date.now();
    // 超时后让仍在进行的事件流查找尽快停下（CR A6）：Promise.race 不会取消已发出的扫描
    const deadline = now + QUEUE_TIMEOUT_MS;
    this.queues ??= BACKLOG_QUEUES.map((name) => {
      const q = new Queue(name, { connection: this.redis.queueConnection });
      q.on('error', (err) => this.logger.warn(`queue ${name} error: ${err.message}`));
      return q;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        Promise.all(
          this.queues.map(async (q) => {
            // 选候选（CR G2-2、G2-4）：普通等待取消费端起到第一个从未处理过的任务为止；优先级等待取各优先级的
            // 候选。候选各自按实际进入等待的时刻比较，不依赖列表位置或入队计数
            const [counts, fifo, prioIds] = await Promise.all([
              q.getJobCounts('waiting', 'prioritized', 'delayed'),
              q.getJobs(['waiting'], 0, FIFO_HEAD_SCAN - 1, true),
              this.redis.queueConnection.eval(
                PRIORITY_HEADS_LUA,
                1,
                q.keys.prioritized!,
                PRIORITY_CANDIDATES,
              ) as Promise<string[]>,
            ]);
            // 候选总数设上限，超时后不再读取任务（CR A9）
            const prio = await Promise.all(
              prioIds
                .slice(0, PRIORITY_CANDIDATES)
                .map((id) => (Date.now() < deadline ? q.getJob(id) : undefined)),
            );
            const candidates = [...fifoCandidates(fifo), ...prio].filter(
              (j): j is Job => j !== undefined && j !== null,
            );
            const starts = await Promise.all(
              candidates.map((j) => this.waitStart(q, j, now, deadline)),
            );
            const since = starts.length ? Math.min(...starts) : null;
            return {
              name: q.name,
              waiting: (counts.waiting ?? 0) + (counts.prioritized ?? 0),
              delayed: counts.delayed ?? 0,
              oldestWaitingAt: since === null ? null : new Date(since).toISOString(),
              oldestWaitMs: since === null ? null : Math.max(0, now - since),
            };
          }),
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), QUEUE_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      this.logger.warn(`queue backlog failed: ${(err as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 任务实际进入等待的时刻（CR G2-1、G2-3）。BullMQ 不在任务上记录这一时刻（延迟到期转入等待时还会把 delay 清零），
   * 但每次进入等待（新增、延迟到期、重试、失锁恢复）都写一条 waiting 事件，每次开始处理写 active 事件。
   * 从最近一次开始处理（留时钟偏差余量）或创建起顺序查找：遇到 active 作废之前的 waiting，取最后一条有效的
   * waiting。事件流已裁剪、超出扫描上限或超时时按退回值估计。
   */
  private async waitStart(q: Queue, job: Job, now: number, deadline: number): Promise<number> {
    const known = knownWaitStart(job);
    if (known !== null) return known;
    let start = String(eventScanFrom(job));
    let candidate: number | null = null;
    for (let page = 0; page < EVENT_SCAN_PAGES && Date.now() < deadline; page += 1) {
      const entries = (await this.redis.queueConnection.xrange(
        q.keys.events!,
        start,
        '+',
        'COUNT',
        EVENT_SCAN_PAGE,
      )) as [string, string[]][];
      const r = scanWaitEvents(entries, job.id!, candidate);
      candidate = r.candidate;
      if (candidate !== null && waitEventSettled(job, r.lastMs)) return candidate;
      if (entries.length < EVENT_SCAN_PAGE) return candidate ?? fallbackWaitStart(job, now);
      start = `(${entries[entries.length - 1]![0]}`;
    }
    return fallbackWaitStart(job, now);
  }
}

interface WaitingJob {
  timestamp: number;
  processedOn?: number;
  opts?: { delay?: number };
}

/** 无需查事件流即可确定的开始等待时刻：从未处理、也不是延迟入队的任务即创建时间；否则为 null */
export function knownWaitStart(job: WaitingJob): number | null {
  return !job.processedOn && !job.opts?.delay ? job.timestamp : null;
}

/**
 * 事件流查找起点：重试或失锁恢复的任务在最近一次开始处理之后才重新进入等待，从 processedOn 前留时钟偏差
 * 余量开始（扫到的 active 会作废之前的 waiting，见 scanWaitEvents）；从未处理的从创建起
 */
export function eventScanFrom(job: WaitingJob): number {
  return job.processedOn ? job.processedOn - CLOCK_SKEW_MS : job.timestamp;
}

/**
 * 已找到的 waiting 是否可以确定为最后一次：从未处理的任务只会进入等待一次；处理过的任务在扫过
 * 最近一次开始处理（含时钟偏差）之后，不会再有该任务的 active
 */
export function waitEventSettled(job: WaitingJob, lastMs: number | null): boolean {
  if (!job.processedOn) return true;
  return lastMs !== null && lastMs > job.processedOn + CLOCK_SKEW_MS;
}

/**
 * 事件流已裁剪、找不到进入等待事件时的估计：重试的任务取最近一次开始处理（偏早，等待时长偏长），
 * 延迟入队的任务取到期时刻（创建 + 入队时的延迟，opts 中保留原值），不晚于统计时刻
 */
export function fallbackWaitStart(job: WaitingJob, now: number): number {
  if (job.processedOn) return Math.max(job.timestamp, job.processedOn);
  return Math.min(now, job.timestamp + (job.opts?.delay ?? 0));
}

/**
 * 顺序处理一页事件：该任务的 waiting 记为候选（流 ID 的毫秒部分），active 作废候选（之后又被取走处理）。
 * 同一毫秒内的先后由完整流 ID 顺序保证（CR G2-3：首次入队与开始处理同毫秒时不会误取首次入队）
 */
export function scanWaitEvents(
  entries: [string, string[]][],
  jobId: string,
  candidate: number | null,
): { candidate: number | null; lastMs: number | null } {
  let lastMs: number | null = null;
  for (const [id, fields] of entries) {
    lastMs = Number(id.split('-')[0]);
    let event: string | undefined;
    let of: string | undefined;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i] === 'event') event = fields[i + 1];
      else if (fields[i] === 'jobId') of = fields[i + 1];
    }
    if (of !== jobId) continue;
    if (event === 'waiting') candidate = lastMs;
    else if (event === 'active') candidate = null;
  }
  return { candidate, lastMs };
}

/**
 * 普通等待的候选（CR G2-4）。新增、延迟到期、重试从一端推入（LPUSH），列表中越靠消费端越早进入；
 * 失锁恢复从消费端推入（RPUSH），排在所有 LPUSH 任务的消费端一侧。从未处理过的任务只能是 LPUSH 进入的，
 * 所以从消费端起到第一个从未处理的任务为止，已包含全部失锁恢复的任务与最早进入的 LPUSH 任务。
 * jobs 按消费顺序排列（getJobs asc）；检查上限 FIFO_HEAD_SCAN
 */
export function fifoCandidates<T extends { processedOn?: number }>(jobs: (T | undefined)[]): T[] {
  const out: T[] = [];
  for (const j of jobs) {
    if (!j) continue;
    out.push(j);
    if (!j.processedOn) break;
  }
  return out;
}

/** 统计范围：缺省为截至现在的近 30 天；只给一端时另一端按 30 天补齐。 */
export function rangeOf(
  q: Pick<DashboardStatsQuery, 'from' | 'to'>,
  now = Date.now(),
): DashboardRange {
  const span = DASHBOARD_DEFAULT_RANGE_DAYS * DAY_MS;
  const to = q.to ? Date.parse(q.to) : q.from ? Date.parse(q.from) + span : now;
  const from = q.from ? Date.parse(q.from) : to - span;
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}
