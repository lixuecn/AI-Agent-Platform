import { z } from 'zod';
import { type Role, ROLES, USER_STATUSES } from './auth';
import { adminReasonBodySchema, adminReasonSchema } from './admin-reason';
import { RUN_STATUSES, type RunStatus } from './jobs';
import { MANUAL_REVIEW_ACTIONS } from './acceptance';

/**
 * 18 管理后台：权限矩阵（REQ-001）。接口与页面共用：ADMIN 全部；REVIEWER 只审核开发者与 Agent；
 * OPERATOR 只看健康与执行技术信息、执行取消与核对（不能调整积分）。
 */
export const ADMIN_PERMISSIONS = {
  /** 开发者申请与 Agent 审核（队列、详情、通过、驳回） */
  review: ['ADMIN', 'REVIEWER'],
  /** Agent 禁用/解除、撤销开发者身份 */
  riskControl: ['ADMIN'],
  /** 用户查询与停用/启用 */
  users: ['ADMIN'],
  /** Job/Run/Invocation 查询、受控取消、未知结果核对、健康总览、告警 */
  operations: ['ADMIN', 'OPERATOR'],
  /** 积分流水、调整、冲正、对账 */
  credits: ['ADMIN'],
  /** 人工处理与评价举报 */
  cases: ['ADMIN'],
  /** 审计日志查询 */
  audit: ['ADMIN'],
} as const satisfies Record<string, readonly Role[]>;
export type AdminPermission = keyof typeof ADMIN_PERMISSIONS;

/** 任一管理角色（可进入管理后台） */
export const ADMIN_CONSOLE_ROLES = [
  'ADMIN',
  'REVIEWER',
  'OPERATOR',
] as const satisfies readonly Role[];

export const hasAdminPermission = (roles: readonly string[], p: AdminPermission) =>
  (ADMIN_PERMISSIONS[p] as readonly string[]).some((r) => roles.includes(r));

const cursorPage = {
  cursor: z.string().min(1).max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
const isoTime = z.iso.datetime({ offset: true });

// ───────────── 用户 ─────────────

export const adminUserQuerySchema = z
  .object({
    keyword: z.string().trim().max(100).optional(),
    role: z.enum(ROLES).optional(),
    status: z.enum(USER_STATUSES).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export type AdminUserQuery = z.infer<typeof adminUserQuerySchema>;

export interface AdminUserView {
  id: string;
  email: string;
  nickname: string;
  roles: Role[];
  status: (typeof USER_STATUSES)[number];
  developerStatus: string | null;
  createdAt: string;
}
export interface AdminUserDetail extends AdminUserView {
  credits: { available: number; held: number } | null;
  jobCount: number;
  agentCount: number;
}

// ───────────── 执行查询、取消与核对 ─────────────

export const adminRunQuerySchema = z
  .object({
    /** Job、Run 或 Invocation ID */
    id: z.uuid().optional(),
    userId: z.uuid().optional(),
    agentId: z.uuid().optional(),
    status: z.enum(RUN_STATUSES).optional(),
    from: isoTime.optional(),
    to: isoTime.optional(),
    ...cursorPage,
  })
  .strict();
export type AdminRunQuery = z.infer<typeof adminRunQuerySchema>;

export interface AdminRunSummary {
  id: string;
  jobId: string;
  jobTitle: string;
  ownerId: string;
  ownerEmail: string;
  status: RunStatus;
  agentNames: string[];
  holdCredits: number;
  errorCode: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface AdminAttemptView {
  attemptNo: number;
  statusCode: number | null;
  errorClass: string | null;
  errorCode: string | null;
  latencyMs: number | null;
  startedAt: string;
}
export interface AdminInvocationView {
  id: string;
  runId: string;
  jobId: string;
  status: string;
  agentId: string;
  agentName: string;
  version: string;
  externalTaskId: string | null;
  attemptCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
  attempts: AdminAttemptView[];
  reconciliation: AdminReconciliationView | null;
}
export interface AdminNodeView {
  id: string;
  nodeKey: string;
  status: string;
  agentName: string | null;
  quotedCredits: number | null;
  errorCode: string | null;
  invocation: AdminInvocationView | null;
  /** 21：被故障切换取代的历史调用（按时间先后） */
  replacedInvocations: AdminInvocationView[];
}
export interface AdminRunDetail extends AdminRunSummary {
  jobStatus: string;
  hold: { status: string; amount: number; consumed: number | null } | null;
  nodes: AdminNodeView[];
  events: { seq: number; type: string; at: string; summary: string | null }[];
}

/** 平台结果口径（10）：确定失败（含超时）、结果不明 */
export const ADMIN_INVOCATION_OUTCOMES = ['failed', 'unknown'] as const;
export type AdminInvocationOutcome = (typeof ADMIN_INVOCATION_OUTCOMES)[number];

export const adminInvocationQuerySchema = z
  .object({
    status: z.enum(['UNKNOWN', 'FAILED', 'SUCCEEDED']).optional(),
    /**
     * 按 10 平台结果口径筛选（与 17 工作台“范围内失败调用 / 结果不明”计数一致）：只含已外发的调用，
     * 取消后完成的不计，failed 含超时。与 status 二选一
     */
    outcome: z.enum(ADMIN_INVOCATION_OUTCOMES).optional(),
    /** 按调用创建时间筛选（17 工作台卡片跳转带日期范围） */
    from: isoTime.optional(),
    to: isoTime.optional(),
    /** 指定调用（页面跟踪已提交核对的生效情况，与当前列表筛选无关；CR 第二批 R2-I01） */
    id: z.uuid().optional(),
    ...cursorPage,
  })
  .strict()
  .refine((q) => !(q.status && q.outcome), {
    path: ['outcome'],
    message: '状态与结果口径不能同时筛选',
  })
  .refine((q) => !(q.id && q.outcome), {
    path: ['id'],
    message: '指定调用时不能按结果口径筛选',
  });

export const RECONCILE_RESOLUTIONS = ['succeeded', 'failed'] as const;
export type ReconcileResolution = (typeof RECONCILE_RESOLUTIONS)[number];
export const reconcileSchema = z
  .object({
    resolution: z.enum(RECONCILE_RESOLUTIONS),
    /** 证据引用：外部任务号查询结果、服务方书面确认等的文字说明 */
    evidence: z.string().trim().min(5, '请填写证据说明').max(1000),
    /** 判定成功时用于向服务方查询结果；调用上已记录的外部任务号优先 */
    externalTaskId: z.string().trim().min(1).max(200).optional(),
    reason: adminReasonSchema,
  })
  .strict();
export type ReconcileInput = z.infer<typeof reconcileSchema>;

export const RECONCILIATION_STATUSES = ['PENDING', 'APPLIED', 'REJECTED'] as const;
export interface AdminReconciliationView {
  id: string;
  resolution: ReconcileResolution;
  status: (typeof RECONCILIATION_STATUSES)[number];
  evidence: string;
  rejectReason: string | null;
  actorId: string;
  createdAt: string;
  appliedAt: string | null;
}

// ───────────── 健康 ─────────────

export const adminHealthQuerySchema = z
  .object({ status: z.enum(['HEALTHY', 'DEGRADED', 'OFFLINE', 'UNKNOWN']).optional() })
  .strict();
export interface AdminHealthRow {
  agentId: string;
  name: string;
  developerId: string;
  status: 'HEALTHY' | 'DEGRADED' | 'OFFLINE' | 'UNKNOWN';
  reason: string | null;
  lastProbeAt: string | null;
  lastProbeOk: boolean | null;
  /** 近 24 小时（10 口径）：确定失败（含超时）占比、结果不明占比；样本不足为 null */
  errorRate: number | null;
  unknownRate: number | null;
  samples: number;
  activeLeases: number;
}

// ───────────── 积分 ─────────────

export const adminLedgerQuerySchema = z
  .object({
    userId: z.uuid(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export const adminRewardLedgerQuerySchema = z
  .object({
    developerId: z.uuid(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export const adminAdjustSchema = z
  .object({
    userId: z.uuid(),
    delta: z
      .number()
      .int()
      .refine((v) => v !== 0, '调整额不能为 0'),
    /** 唯一业务键：同一调整重复提交只生效一次 */
    businessKey: z.string().trim().min(8).max(100),
    reason: adminReasonSchema,
  })
  .strict();
/** 冲正：同一流水只能冲正一次（03 业务键 reversal:<流水 ID>），重复提交返回已有冲正 */
export const adminReverseSchema = z
  .object({ ledgerId: z.uuid(), reason: adminReasonSchema })
  .strict();
export interface AdminReconcileDiff {
  source: 'credits' | 'rewards' | 'settlement';
  kind: string;
  subjectId: string;
  detail: Record<string, unknown>;
}

// ───────────── 人工处理与举报 ─────────────

/** 人工处理（16 handleCase）：理由同时作为处理说明记入处理单 */
export const adminCaseHandleSchema = z
  .object({ action: z.enum(MANUAL_REVIEW_ACTIONS), reason: adminReasonSchema })
  .strict();
export interface AdminCaseView {
  id: string;
  jobId: string;
  jobTitle: string;
  ownerId: string;
  runId: string;
  kind: string;
  status: string;
  overLimit: boolean;
  escalatedAt: string | null;
  createdAt: string;
}
/**
 * 人工处理队列（REQ-007）：16 的人工处理单（拒绝超限、超期待验收），以及服务被禁用的结果不明 Run
 * （13 没有“暂停”状态：禁用后未发出的调用直接失败并退款；可能已执行的转为结果不明，经核对处理）。
 */
export interface AdminManualQueue {
  cases: AdminCaseView[];
  disabledRuns: AdminRunSummary[];
}
export interface AdminReportGroup {
  reviewId: string;
  agentId: string;
  agentName: string;
  rating: number;
  comment: string;
  reviewStatus: string;
  reports: number;
  reasons: string[];
  lastReportedAt: string;
}
export const adminReviewHideSchema = adminReasonBodySchema;

// ───────────── 告警 ─────────────

export const ADMIN_ALERT_KINDS = [
  'RUN_FAILED',
  'UNKNOWN_OUTCOME',
  'OUTBOX_FAILED',
  'CREDENTIAL_REJECTED',
  'AGENT_OFFLINE',
  'RECONCILE_DIFF',
] as const;
export type AdminAlertKind = (typeof ADMIN_ALERT_KINDS)[number];
export const ADMIN_ALERT_DAYS = 7;
export const adminAlertQuerySchema = z
  .object({
    kind: z.enum(ADMIN_ALERT_KINDS).optional(),
    /** 查询字符串只接受 true / false（z.coerce.boolean 会把 "false" 转成 true，CR I-06） */
    includeAcked: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** 有时间窗的类别（执行失败、凭据鉴权失败、对账差异）的起点，默认近 7 天 */
    since: isoTime.optional(),
    /** 有时间窗的类别的终点（17 工作台“积分一致性告警”卡片跳转带范围终点）；当前状态类不受影响 */
    until: isoTime.optional(),
  })
  .strict();
/** 每类告警单次最多返回的条数（超出时只显示最近的） */
export const ADMIN_ALERT_LIMIT = 100;
export interface AdminAlert {
  kind: AdminAlertKind;
  /** 同类告警内的唯一键（错误码、Run ID、Outbox ID、Agent ID、告警 ID） */
  key: string;
  title: string;
  count: number;
  lastAt: string;
  detail: Record<string, unknown>;
  acked: { by: string; at: string; reason: string } | null;
}
export const adminAlertAckSchema = z
  .object({
    kind: z.enum(ADMIN_ALERT_KINDS),
    key: z.string().trim().min(1).max(200),
    reason: adminReasonSchema,
  })
  .strict();

// ───────────── 审计 ─────────────

export const adminAuditQuerySchema = z
  .object({
    actorId: z.uuid().optional(),
    action: z.string().trim().max(100).optional(),
    resourceType: z.string().trim().max(50).optional(),
    resourceId: z.string().trim().max(200).optional(),
    from: isoTime.optional(),
    to: isoTime.optional(),
    ...cursorPage,
  })
  .strict();
export interface AdminAuditEntry {
  id: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  requestId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}
