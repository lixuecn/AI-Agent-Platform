import { z } from 'zod';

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

/** `GET /developer/agents/:id/metrics`（10 REQ-004 第一段：健康与并发；调用指标随 13 接入）。 */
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
}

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
