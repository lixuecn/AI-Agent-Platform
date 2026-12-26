import { z } from 'zod';
import { AGENT_INVOCATION_STATUSES, type AgentInvocationStatus } from './jobs';
import type { SampledValue } from './marketplace';

/** 10 服务治理：健康状态、探测阈值、并发租约与监控视图（PRD §4.4、FR-09、FR-10）。 */

export const AGENT_HEALTH_STATUSES = ['UNKNOWN', 'HEALTHY', 'DEGRADED', 'OFFLINE'] as const;
export type AgentHealthStatus = (typeof AGENT_HEALTH_STATUSES)[number];

export const AGENT_HEALTH_LABELS: Record<AgentHealthStatus, string> = {
  UNKNOWN: '未知',
  HEALTHY: '健康',
  DEGRADED: '降级',
  OFFLINE: '离线',
};

/** 健康探测与判定参数（PRD FR-10 建议值；requirements 待确认项 1）。 */
export const HEALTH_POLICY = {
  /** 探测间隔与抖动（±10%） */
  intervalMs: 60_000,
  jitterRatio: 0.1,
  /** 单次探测超时与响应上限 */
  probeTimeoutMs: 5_000,
  probeMaxBytes: 16 * 1024,
  /** 连续失败次数 → OFFLINE */
  offlineAfterFailures: 3,
  /** 最近 N 次中失败 ≥ M → DEGRADED */
  degradedWindow: 10,
  degradedFailures: 3,
  /** 连续成功次数 → HEALTHY */
  healthyAfterSuccesses: 2,
  /** 真实调用：最近 N 次结果中错误率超过阈值（且样本足够）→ DEGRADED */
  callWindow: 20,
  callMinSamples: 5,
  callErrorRate: 0.3,
  /** 原始探测记录保留天数 */
  checkRetentionDays: 7,
} as const;

/** 平台对单个 Agent 的并发上限（与版本声明的 maxConcurrency 取较小值；requirements 待确认项 2）。 */
export const PLATFORM_AGENT_MAX_CONCURRENCY = 20;

export interface HealthCheckView {
  observedAt: string;
  ok: boolean;
  status: AgentHealthStatus;
  latencyMs: number;
  reason: string | null;
  version: number | null;
}

/**
 * 服务指标（10 REQ-003）：只统计已外发（attemptCount > 0）的调用，窗口按调用创建时间。
 * 成功率 = 成功 / (成功 + 失败 + 超时)：用户取消与结果不明不计入分母，结果不明单独显示（PRD FR-15）。
 * 耗时为成功调用从派发到结束的端到端耗时；队列等待为受理到首次外发。
 */
export interface InvocationCounts {
  total: number;
  succeeded: number;
  failed: number;
  timedOut: number;
  unknown: number;
  cancelled: number;
}

export interface AgentMetricsSummary extends InvocationCounts {
  /** 进行中（已外发、未到终态） */
  inFlight: number;
  /** 样本数 = 成功 + 失败 + 超时；少于 MIN_TRUSTED_SAMPLES 时 trusted 为 false（样本不足） */
  successRate: SampledValue;
  p50Ms: number | null;
  p95Ms: number | null;
  queueWaitP95Ms: number | null;
}

export interface AgentMetricsHour extends InvocationCounts {
  /** 窗口起止：完整小时取回算结果；查询范围首尾不足一小时的部分按原始调用实时计算（partial 为 true） */
  windowStart: string;
  windowEnd: string;
  partial: boolean;
  /** 与汇总相同的口径与样本不足标记 */
  successRate: SampledValue;
  p50Ms: number | null;
  p95Ms: number | null;
  queueWaitP95Ms: number | null;
}

/**
 * 指标回算周期；每次重算水位之后有变化的调用所在的完整小时窗口。
 * 水位回退 METRICS_ROLLUP_OVERLAP_MS，覆盖回算开始前尚未提交的写入。
 */
export const METRICS_ROLLUP_MS = 5 * 60_000;
export const METRICS_ROLLUP_OVERLAP_MS = 10 * 60_000;
/** 市场与匹配使用的质量统计窗口 */
export const QUALITY_WINDOW_DAYS = 30;
/** 小时聚合的保留期（10 待确认项 3，假设值） */
export const METRICS_RETENTION_DAYS = 90;

/** `GET /developer/agents/:id/metrics`（10 REQ-004）：健康、并发与调用指标。 */
export interface AgentMonitorView {
  health: {
    status: AgentHealthStatus;
    reason: string | null;
    changedAt: string | null;
    nextProbeAt: string | null;
  };
  /** 时间范围内的探测记录，按时间倒序，最多 MONITOR_MAX_CHECKS 条 */
  checks: HealthCheckView[];
  /** 范围内记录超过上限、更早的记录未返回（需缩小时间范围） */
  checksTruncated: boolean;
  concurrency: {
    /** 占用中（含异步保留与待核对） */
    current: number;
    pendingReconcile: number;
    /** min(版本 maxConcurrency, 平台上限)；未发布时为空 */
    limit: number | null;
  };
  /** 时间范围内的调用指标（实时汇总） */
  metrics: AgentMetricsSummary;
  /** 按小时窗口的指标（回算结果，最多滞后一个回算周期），按时间倒序 */
  hourly: AgentMetricsHour[];
  /** 21：熔断状态与最近的状态变化（原因与指标快照） */
  breaker: AgentBreakerView;
}

export interface AgentBreakerView {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  reason: string | null;
  /** OPEN 的冷却截止时刻 */
  openUntil: string | null;
  cooldownMs: number;
  events: {
    fromState: string;
    toState: string;
    reason: string;
    snapshot: Record<string, unknown>;
    createdAt: string;
  }[];
}

export const BREAKER_STATE_LABELS: Record<AgentBreakerView['state'], string> = {
  CLOSED: '正常',
  OPEN: '熔断中',
  HALF_OPEN: '半开探测',
};

/** 监控查询的时间范围：默认最近 24 小时，最长 7 天（原始探测记录保留期）。 */
export const MONITOR_DEFAULT_RANGE_MS = 24 * 3600_000;
export const MONITOR_MAX_RANGE_MS = HEALTH_POLICY.checkRetentionDays * 86_400_000;
/** 覆盖默认 24 小时的全部探测：86400 秒 ÷ 最短间隔 54 秒 = 1600 条 */
export const MONITOR_MAX_CHECKS = 1600;

export const agentMonitorQuerySchema = z
  .object({
    from: z.iso.datetime({ offset: true, message: 'from 必须是 ISO 8601 时间' }).optional(),
    to: z.iso.datetime({ offset: true, message: 'to 必须是 ISO 8601 时间' }).optional(),
  })
  .strict()
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    message: 'from 不能晚于 to',
    path: ['from'],
  });
export type AgentMonitorQuery = z.infer<typeof agentMonitorQuerySchema>;

/**
 * `GET /developer/invocations`（10 REQ-004）：自有 Agent 的调用摘要。
 * 白名单字段：不含用户输入、输出内容与用户身份（PRD §2：开发者不默认查看调用上下文）。
 */
export interface DeveloperInvocationView {
  id: string;
  agentId: string;
  agentName: string;
  version: number;
  status: AgentInvocationStatus;
  attemptCount: number;
  createdAt: string;
  finishedAt: string | null;
  /** 派发到结束的耗时；未结束为空 */
  durationMs: number | null;
  errorCode: string | null;
}

export interface DeveloperInvocationListView {
  items: DeveloperInvocationView[];
  nextCursor: string | null;
  /** 17：符合筛选条件的总数（不受分页影响），与工作台卡片一致 */
  total: number;
}

export const developerInvocationQuerySchema = z
  .object({
    agentId: z.uuid({ message: 'agentId 必须是 UUID' }).optional(),
    status: z.enum(AGENT_INVOCATION_STATUSES).optional(),
    from: z.iso.datetime({ offset: true, message: 'from 必须是 ISO 8601 时间' }).optional(),
    to: z.iso.datetime({ offset: true, message: 'to 必须是 ISO 8601 时间' }).optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict()
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    message: 'from 不能晚于 to',
    path: ['from'],
  });
export type DeveloperInvocationQuery = z.infer<typeof developerInvocationQuerySchema>;
