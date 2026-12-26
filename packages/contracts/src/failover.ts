import { z } from 'zod';

/**
 * 21 熔断（REQ-001，PRD FR-10）。阈值为假设值，集中在这里，26 再接管理界面。
 */
export const BREAKER_LIMITS = {
  /** 连续计入的失败次数达到后熔断 */
  consecutiveFailures: 5,
  /** 错误率窗口与阈值：窗口内计入样本 ≥ minSamples 且失败率 ≥ errorRate 时熔断 */
  windowMs: 5 * 60_000,
  minSamples: 10,
  errorRate: 0.5,
  /** 首次冷却；半开探测失败后翻倍，上限 maxCooldownMs */
  cooldownMs: 2 * 60_000,
  maxCooldownMs: 30 * 60_000,
} as const;

export const BREAKER_STATES = ['CLOSED', 'OPEN', 'HALF_OPEN'] as const;
export type BreakerState = (typeof BREAKER_STATES)[number];

/**
 * 计入熔断的失败（非用户原因）：结果不明、401/403/404/410、超时、5xx、网络错误、协议或输出不合规。
 * 不计入：输入或请求被拒（400/422）、限流 429、服务方声明的任务失败与取消、平台侧原因（凭据、出站、授权、熔断本身）。
 */
export const BREAKER_COUNTED_FAILURES = [
  'AGENT_UNREACHABLE',
  'AGENT_AUTH_FAILED',
  'AGENT_ENDPOINT_GONE',
  'AGENT_UNAVAILABLE',
  'AGENT_SERVER_ERROR',
  'AGENT_TIMEOUT',
  'AGENT_NETWORK_ERROR',
  'AGENT_PROTOCOL_ERROR',
  'AGENT_OUTPUT_INVALID',
] as const;

/** 调用结果对熔断的意义：成功、计入的失败、不计入 */
export type CallOutcomeKind = 'SUCCESS' | 'FAILURE' | 'IGNORED';

export function outcomeKindOf(status: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN', code?: string | null): CallOutcomeKind {
  if (status === 'SUCCEEDED') return 'SUCCESS';
  if (status === 'UNKNOWN') return 'FAILURE';
  return code && (BREAKER_COUNTED_FAILURES as readonly string[]).includes(code) ? 'FAILURE' : 'IGNORED';
}

/** 21 故障切换（REQ-002） */
export const FAILOVER_LIMITS = {
  /** 每个节点最多切换次数（含确认后的切换） */
  maxSwitchesPerNode: 2,
  /** 切换确认请求的有效期（模板任务不超过总期限） */
  requestTtlMs: 24 * 60 * 60_000,
} as const;

/**
 * 不切换的失败：用户原因或切换解决不了的问题（换服务结果一样，或会违背用户意图）。
 * 其余“确定未交付”的失败（服务方失败、不可执行、熔断、满载超时、产物被拒等）可以切换。
 */
export const FAILOVER_EXCLUDED_CODES = [
  'INPUT_INVALID',
  'AGENT_INPUT_REJECTED',
  'CONSENT_REQUIRED',
  'MAPPING_UNRESOLVED',
  'ATTACHMENT_UNAVAILABLE',
  'RESULT_AFTER_CANCEL',
  'WORKFLOW_TIMEOUT',
  'IDEMPOTENCY_CONFLICT',
  'INVOCATION_ABORTED',
] as const;

export const isFailoverEligibleCode = (code: string) =>
  !(FAILOVER_EXCLUDED_CODES as readonly string[]).includes(code);

export const SWITCH_REQUEST_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
] as const;
export type SwitchRequestStatus = (typeof SWITCH_REQUEST_STATUSES)[number];

export const SWITCH_REQUEST_STATUS_LABELS: Record<SwitchRequestStatus, string> = {
  PENDING: '待确认',
  CONFIRMED: '已确认',
  REJECTED: '已拒绝',
  EXPIRED: '已过期',
  CANCELLED: '已作废',
};

/** 需要用户确认的原因 */
export const SWITCH_REASONS = [
  'NOT_AUTHORIZED',
  'USER_SELECTED_AGENT',
  'PRICE_HIGHER',
  'DATA_POLICY_WIDER',
] as const;
export type SwitchReason = (typeof SWITCH_REASONS)[number];
export const SWITCH_REASON_LABELS: Record<SwitchReason, string> = {
  NOT_AUTHORIZED: '下单时未允许自动切换',
  USER_SELECTED_AGENT: '任务指定了服务',
  PRICE_HIGHER: '新服务价格高于原报价',
  DATA_POLICY_WIDER: '新服务的数据政策更宽松',
};

export interface SwitchAgentView {
  agentId: string;
  agentName: string;
  developerName: string;
  version: number;
  serviceCredits: number;
  dataPolicy: string;
}

export interface SwitchRequestView {
  id: string;
  runId: string;
  nodeId: string;
  nodeLabel: string | null;
  status: SwitchRequestStatus;
  reasons: SwitchReason[];
  /** 原服务失败原因 */
  failure: { errorCode: string; message: string };
  from: SwitchAgentView;
  to: SwitchAgentView;
  /** 新服务费 − 原服务费（可为负） */
  priceDelta: number;
  /** 确认时需要再冻结的积分（全部按当前价格交付时的结算额超出现有冻结的部分） */
  extraHoldCredits: number;
  /** 会发给新服务的输入字段与附件（与原服务相同） */
  fields: string[];
  attachments: { id: string; filename: string }[];
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
}

export const resolveSwitchRequestSchema = z.object({
  /** 确认前看到的需补冻结额（确认时必填）：与当前计算不一致时返回 409，避免按过期信息确认 */
  expectedExtraHoldCredits: z.number().int().min(0).optional(),
});
export type ResolveSwitchRequestInput = z.infer<typeof resolveSwitchRequestSchema>;
