import { z } from 'zod';
import type { Role } from './auth';
import type { AgentHealthStatus } from './governance';
import type { JobStatus } from './jobs';
import type { SampledValue } from './marketplace';
import type { AgentStatus } from './registry';

/** 17 工作台（PRD FR-16、§11.1 `GET /dashboard/stats`）。 */

export const DASHBOARD_VIEWS = ['consumer', 'developer', 'admin'] as const;
export type DashboardView = (typeof DASHBOARD_VIEWS)[number];

export const DASHBOARD_VIEW_LABELS: Record<DashboardView, string> = {
  consumer: '我的任务',
  developer: '我的服务',
  admin: '平台运行',
};

/** 各视图需要的角色（任一）；消费者视图登录即可。 */
export const DASHBOARD_VIEW_ROLES: Record<DashboardView, readonly Role[] | null> = {
  consumer: null,
  developer: ['DEVELOPER'],
  admin: ['ADMIN', 'OPERATOR'],
};

export function dashboardViewsFor(roles: readonly Role[] | undefined): DashboardView[] {
  return DASHBOARD_VIEWS.filter((v) => {
    const need = DASHBOARD_VIEW_ROLES[v];
    return !need || need.some((r) => roles?.includes(r));
  });
}

/** 多角色默认视图（待确认项 2 的假设）：开发者优先，其次管理员，最后消费者。 */
export function defaultDashboardView(roles: readonly Role[] | undefined): DashboardView {
  const views = dashboardViewsFor(roles);
  if (views.includes('developer')) return 'developer';
  if (views.includes('admin')) return 'admin';
  return 'consumer';
}

/** 默认统计范围近 30 天（待确认项 1）；最长一年。 */
export const DASHBOARD_DEFAULT_RANGE_DAYS = 30;
export const DASHBOARD_MAX_RANGE_DAYS = 366;
/** 最近成果条数（REQ-001） */
export const DASHBOARD_RECENT_ARTIFACTS = 5;

const iso = z.iso.datetime({ offset: true, message: '必须是 ISO 8601 时间' });

export const dashboardStatsQuerySchema = z
  .object({
    view: z.enum(DASHBOARD_VIEWS, '视图不正确'),
    from: iso.optional(),
    to: iso.optional(),
  })
  .strict()
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    message: '开始时间不能晚于结束时间',
    path: ['from'],
  })
  .refine(
    (q) =>
      !q.from ||
      !q.to ||
      Date.parse(q.to) - Date.parse(q.from) <= DASHBOARD_MAX_RANGE_DAYS * 86_400_000,
    { message: `统计范围最长 ${DASHBOARD_MAX_RANGE_DAYS} 天`, path: ['to'] },
  );
export type DashboardStatsQuery = z.infer<typeof dashboardStatsQuerySchema>;

/** 实际统计的时间范围（含两端） */
export interface DashboardRange {
  from: string;
  to: string;
}

/** 消费者卡片的任务分组：7 个任务状态，外加“等待外部结果”（执行中且当前 Run 为 WAITING_EXTERNAL） */
export type ConsumerJobBucket = JobStatus | 'WAITING_EXTERNAL';
export const CONSUMER_JOB_BUCKETS: readonly ConsumerJobBucket[] = [
  'QUEUED',
  'RUNNING',
  'WAITING_EXTERNAL',
  'REVIEWING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'DISPUTED',
];
export const CONSUMER_JOB_BUCKET_LABELS: Record<ConsumerJobBucket, string> = {
  QUEUED: '排队中',
  RUNNING: '执行中',
  WAITING_EXTERNAL: '等待外部结果',
  REVIEWING: '待验收',
  COMPLETED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
  DISPUTED: '争议中',
};

export interface RecentArtifactView {
  id: string;
  name: string;
  /** 声明类型（text / image / file …） */
  type: string;
  mimeType: string | null;
  jobId: string;
  jobTitle: string;
  createdAt: string;
}

export interface ConsumerStats {
  view: 'consumer';
  range: DashboardRange;
  /** 范围内创建的任务：总数与按分组（“等待外部结果”是“执行中”的子集） */
  jobs: { total: number; byBucket: Record<ConsumerJobBucket, number> };
  /** 当前待验收（不受日期范围限制：这是待办） */
  pendingReview: number;
  credits: { available: number; held: number; /** 范围内结算消费 */ settled: number };
  recentArtifacts: RecentArtifactView[];
}

export interface DeveloperStats {
  view: 'developer';
  range: DashboardRange;
  agents: { total: number; byStatus: Record<AgentStatus, number> };
  /** 已发布服务的健康分布 */
  health: { published: number; byHealth: Record<AgentHealthStatus, number> };
  /** 范围内已外发的调用（10 口径） */
  invocations: {
    total: number;
    succeeded: number;
    failed: number;
    timedOut: number;
    unknown: number;
    cancelled: number;
    successRate: SampledValue;
    /** 成功调用耗时中位数；成功率样本不足时为空 */
    p50Ms: number | null;
  };
  rewards: { balance: number; /** 范围内发放（不含冲正） */ granted: number };
}

export interface QueueBacklog {
  name: string;
  waiting: number;
  delayed: number;
  /**
   * 最老等待任务实际进入等待的时刻（新增、延迟到期转入或重试后重新进入，取最近一次）；无等待为空
   */
  oldestWaitingAt: string | null;
  /** 最老等待任务已等待的毫秒数（统计时刻减 oldestWaitingAt）；无等待为空 */
  oldestWaitMs: number | null;
}

export interface AdminStats {
  view: 'admin';
  range: DashboardRange;
  /** Redis 不可用时为 null（其余数字照常返回） */
  queues: QueueBacklog[] | null;
  /** 未结束的 Run（不含结果待核对） */
  activeRuns: number;
  /** 已发布服务中 HEALTHY 的占比；没有已发布服务时 value 为 null */
  availability: { healthy: number; published: number; value: number | null };
  /** 范围内已外发调用中的确定失败（含超时）与结果不明（10 口径） */
  outcomes: { failed: number; unknown: number };
  /** 范围内新增的积分一致性告警（16 对账差异） */
  reconcileAlerts: number;
}

export type DashboardStats = ConsumerStats | DeveloperStats | AdminStats;
