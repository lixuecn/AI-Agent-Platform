import { z } from 'zod';
import type { SampledValue } from './marketplace';

/**
 * 成果验收、结算与评价（16，PRD §4.2 / §4.4 / FR-14 / FR-15）。
 * 验收通过按已交付报价项结算并发放奖励；拒绝后有限次数重做，超限或超期转人工处理；
 * 评价针对实际交付服务的 Agent，评分附样本量与统计窗口。
 */

export const REVIEW_LIMITS = {
  /** 每个任务的重做次数上限（REQ-003.02，可由 JOB_MAX_REDO 覆盖） */
  maxRedo: 2,
  /** 待验收提醒（REQ-004，可由 REVIEW_REMIND_HOURS 覆盖） */
  remindHours: 72,
  /** 待验收超期转人工（REQ-004，可由 REVIEW_ESCALATE_DAYS 覆盖） */
  escalateDays: 14,
  /** 拒绝原因长度（REQ-003.01） */
  reasonMin: 10,
  reasonMax: 1000,
  expectationMax: 1000,
} as const;

export const RATING_LIMITS = {
  /** 评分统计窗口（REQ-006） */
  windowDays: 90,
  /** 可信评分的最少样本（REQ-006：样本 < 3 显示“暂无可信评分”） */
  minSamples: 3,
  /** 评价提交后可修改的期限（REQ-005） */
  editDays: 30,
  /** 防刷：同一用户对同一 Agent 在该时长内的多条评价只计入一条评分（REQ-005） */
  dedupHours: 24,
  /** 评分统计刷新间隔（REQ-006） */
  refreshMs: 10 * 60_000,
  commentMax: 1000,
  reportReasonMax: 500,
} as const;

// ───────────── 验收与重做 ─────────────

/**
 * 验收与拒绝都绑定用户确认的那次执行（`runId`，CR B-03）：页面打开后任务已被拒绝重做、进入新一次待验收时，
 * 旧确认框提交的请求返回 409，要求刷新后重新确认。通过时同时确认将结算的金额。
 */
export const reviewDecisionSchema = z.discriminatedUnion('decision', [
  z
    .object({
      decision: z.literal('accept'),
      runId: z.string().uuid('执行 ID 不正确'),
      settleCredits: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      decision: z.literal('reject'),
      runId: z.string().uuid('执行 ID 不正确'),
      reason: z.string().trim().min(REVIEW_LIMITS.reasonMin).max(REVIEW_LIMITS.reasonMax),
      expectation: z.string().trim().max(REVIEW_LIMITS.expectationMax).optional(),
    })
    .strict(),
]);
export type ReviewDecisionRequest = z.infer<typeof reviewDecisionSchema>;

/** 重做：绑定被拒绝的那次执行，并确认新冻结金额（= 原报价合计），与服务端不一致时拒绝 */
export const redoRequestSchema = z
  .object({ runId: z.string().uuid('执行 ID 不正确'), heldCredits: z.number().int().min(0) })
  .strict();
export type RedoRequest = z.infer<typeof redoRequestSchema>;

export const REVIEW_CASE_KINDS = ['REJECTED', 'OVERDUE'] as const;
export type ReviewCaseKind = (typeof REVIEW_CASE_KINDS)[number];
/**
 * 验收处理单（每个 Run 至多一条）：
 * OPEN 已拒绝、用户可直接重做；MANUAL 在人工处理队列（超限或超期）；
 * REDONE 已重做（用户或人工批准）；ACCEPTED 用户随后验收通过；SETTLED 人工按交付结算；REFUNDED 人工全额退还。
 */
export const REVIEW_CASE_STATUSES = [
  'OPEN',
  'MANUAL',
  'REDONE',
  'ACCEPTED',
  'SETTLED',
  'REFUNDED',
] as const;
export type ReviewCaseStatus = (typeof REVIEW_CASE_STATUSES)[number];
export const REVIEW_CASE_STATUS_LABELS: Record<ReviewCaseStatus, string> = {
  OPEN: '已拒绝，可重做',
  MANUAL: '人工处理中',
  REDONE: '已重做',
  ACCEPTED: '已验收',
  SETTLED: '人工处理：按交付结算',
  REFUNDED: '人工处理：全额退还',
};

/** 人工处理动作（REQ-003.03，18 调用） */
export const MANUAL_REVIEW_ACTIONS = ['redo', 'settle', 'refund'] as const;
export type ManualReviewAction = (typeof MANUAL_REVIEW_ACTIONS)[number];

export interface AcceptanceItemView {
  nodeId: string;
  label: string | null;
  agentId: string;
  agentName: string;
  serviceCredits: number;
  delivered: boolean;
}

export interface ReviewCaseView {
  id: string;
  runId: string;
  kind: ReviewCaseKind;
  status: ReviewCaseStatus;
  reason: string | null;
  expectation: string | null;
  overLimit: boolean;
  newRunId: string | null;
  createdAt: string;
  handledAt: string | null;
  /** 18：平台人工处理意见（用户可见） */
  handlerNote: string | null;
}

/** 任务详情的验收面板（REQ-007）：将结算与释放的金额、已交付与未交付项、重做状态 */
export interface AcceptanceView {
  jobId: string;
  runId: string | null;
  /** 当前可执行的操作 */
  canAccept: boolean;
  canReject: boolean;
  canRedo: boolean;
  /** 部分交付：Run 失败或取消但有已交付节点 */
  partial: boolean;
  items: AcceptanceItemView[];
  /** 验收通过将结算（已交付服务费 + 对应平台费）与释放的积分 */
  settleCredits: number;
  serviceCredits: number;
  platformFee: number;
  releaseCredits: number;
  heldCredits: number;
  /** 重做的冻结金额（原报价合计） */
  redoCredits: number;
  redoUsed: number;
  redoLimit: number;
  case: ReviewCaseView | null;
  history: ReviewCaseView[];
}

export interface AcceptResultView {
  jobId: string;
  runId: string;
  status: 'COMPLETED';
  settledCredits: number;
  releasedCredits: number;
}

export interface RejectResultView {
  jobId: string;
  case: ReviewCaseView;
}

export interface RedoResultView {
  jobId: string;
  runId: string;
  status: 'QUEUED';
  heldCredits: number;
  eventsUrl: string;
}

// ───────────── 评价与评分 ─────────────

export const ratingSchema = z
  .object({
    agentId: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().max(RATING_LIMITS.commentMax).default(''),
  })
  .strict();
export type RatingRequest = z.input<typeof ratingSchema>;

export const reviewReportSchema = z
  .object({ reason: z.string().trim().min(1).max(RATING_LIMITS.reportReasonMax) })
  .strict();

export const agentReviewsQuerySchema = z.object({
  // 空游标不当作第一页（CR S-01）
  cursor: z.string().min(1, '分页游标无效').max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
export type AgentReviewsQuery = z.output<typeof agentReviewsQuerySchema>;

/** 评分摘要：平均星级（1–5）、样本数、是否可信与统计窗口 */
export interface RatingSummary extends SampledValue {
  windowDays: number;
}

/** 任务发布者对本任务某个服务的评价（可评价的服务都列出，未评价时 rating 为空） */
export interface JobRatingView {
  agentId: string;
  agentName: string;
  reviewId: string | null;
  rating: number | null;
  comment: string;
  editableUntil: string | null;
  canEdit: boolean;
}

/** 公开评价：不含任务内容，评价人只显示脱敏昵称 */
export interface AgentReviewView {
  id: string;
  rating: number;
  comment: string;
  reviewerName: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentReviewsView {
  stats: RatingSummary & { refreshedAt: string | null };
  items: AgentReviewView[];
  nextCursor: string | null;
}

/** 评价人昵称脱敏：只保留首尾字符 */
export function maskName(name: string): string {
  const chars = [...name.trim()];
  if (chars.length === 0) return '匿名用户';
  if (chars.length <= 2) return `${chars[0]}*`;
  return `${chars[0]}${'*'.repeat(Math.min(chars.length - 2, 3))}${chars[chars.length - 1]}`;
}

// ───────────── 站内通知（最小实现，REQ-004） ─────────────

export const NOTIFICATION_TYPES = ['review.remind', 'review.escalated'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface NotificationView {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  jobId: string | null;
  readAt: string | null;
  createdAt: string;
}
