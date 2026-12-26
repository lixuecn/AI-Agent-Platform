import { z } from 'zod';
import type { RunWorkflowView } from './workflow';
import type { ArtifactView } from './delivery';
import { DATA_POLICIES, EXECUTION_MODES } from './registry';
import type { MatchFilterReason } from './marketplace';
import type { SwitchRequestView } from './failover';

/**
 * 13 任务、报价与调用执行（PRD §4.4、FR-07、FR-09、FR-14、§11.2）。
 * 状态机转移表在这里单处定义：数据库条件更新、Worker、页面标签都以它为准。
 */

// ───────────── 状态机（REQ-004） ─────────────

export const JOB_STATUSES = [
  'QUEUED',
  'RUNNING',
  'REVIEWING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'DISPUTED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const RUN_STATUSES = [
  'QUEUED',
  'RUNNING',
  'WAITING_EXTERNAL',
  'RETRY_WAIT',
  'CANCEL_REQUESTED',
  'UNKNOWN_OUTCOME',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const NODE_RUN_STATUSES = [
  'PENDING',
  'READY',
  'RUNNING',
  'WAITING_EXTERNAL',
  /** 21：原服务失败、切换到超出用户授权范围的候选，等待用户确认 */
  'WAITING_CONFIRMATION',
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
] as const;
export type NodeRunStatus = (typeof NODE_RUN_STATUSES)[number];

export const AGENT_INVOCATION_STATUSES = [
  'PREPARED',
  'SENT',
  'RETRY_WAIT',
  'ACCEPTED',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'UNKNOWN',
] as const;
export type AgentInvocationStatus = (typeof AGENT_INVOCATION_STATUSES)[number];

export const ASSIGNMENT_STATUSES = [
  'PROPOSED',
  'ACCEPTED',
  'DISPATCHED',
  'DECLINED',
  'EXPIRED',
  'CANCELLED',
  /** 21：故障切换后被新分配取代（历史保留） */
  'REPLACED',
] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

type Table<S extends string> = Record<S, readonly S[]>;

/**
 * Job：FAILED / CANCELLED 可以“重新执行”回到 QUEUED（REQ-013，新 Run，历史保留）；
 * REVIEWING 之后由 16 推进（验收、重做、争议）。COMPLETED 是唯一不可离开的状态。
 */
export const JOB_TRANSITIONS: Table<JobStatus> = {
  QUEUED: ['RUNNING', 'FAILED', 'CANCELLED'],
  RUNNING: ['REVIEWING', 'FAILED', 'CANCELLED'],
  // 16：重做回到排队（新 Run）；人工全额退还关闭为 FAILED
  REVIEWING: ['COMPLETED', 'DISPUTED', 'RUNNING', 'FAILED', 'QUEUED'],
  DISPUTED: ['COMPLETED', 'FAILED'],
  FAILED: ['QUEUED'],
  CANCELLED: ['QUEUED'],
  COMPLETED: [],
};

/** Run：SUCCEEDED / FAILED / CANCELLED 是终态；UNKNOWN_OUTCOME 只能由核对（18）转为终态。 */
export const RUN_TRANSITIONS: Table<RunStatus> = {
  QUEUED: ['RUNNING', 'CANCELLED', 'FAILED'],
  RUNNING: [
    'WAITING_EXTERNAL',
    'RETRY_WAIT',
    'CANCEL_REQUESTED',
    'UNKNOWN_OUTCOME',
    'SUCCEEDED',
    'FAILED',
  ],
  // 21：异步任务确定失败后转入故障切换，Run 回到 RUNNING 重新派发
  WAITING_EXTERNAL: ['CANCEL_REQUESTED', 'UNKNOWN_OUTCOME', 'SUCCEEDED', 'FAILED', 'RUNNING'],
  RETRY_WAIT: ['RUNNING', 'CANCELLED', 'FAILED', 'UNKNOWN_OUTCOME'],
  CANCEL_REQUESTED: ['CANCELLED', 'UNKNOWN_OUTCOME'],
  UNKNOWN_OUTCOME: ['SUCCEEDED', 'FAILED', 'CANCELLED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
};

/**
 * 21 故障切换：确定未交付的 READY / RUNNING 节点改绑到新服务后回到 READY 重新派发（自动切换），
 * 或进入 WAITING_CONFIRMATION 等用户确认；确认后回到 READY，拒绝或过期转 FAILED。
 */
export const NODE_RUN_TRANSITIONS: Table<NodeRunStatus> = {
  PENDING: ['READY', 'SKIPPED', 'CANCELLED'],
  READY: ['RUNNING', 'FAILED', 'CANCELLED', 'WAITING_CONFIRMATION'],
  RUNNING: ['WAITING_EXTERNAL', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'READY', 'WAITING_CONFIRMATION'],
  WAITING_EXTERNAL: ['SUCCEEDED', 'FAILED', 'CANCELLED', 'READY', 'WAITING_CONFIRMATION'],
  WAITING_CONFIRMATION: ['READY', 'FAILED', 'CANCELLED'],
  SUCCEEDED: [],
  FAILED: [],
  SKIPPED: [],
  CANCELLED: [],
};

/** Invocation：UNKNOWN 只能由核对转为 SUCCEEDED / FAILED（不自动重放，PRD §8.7）。 */
export const INVOCATION_TRANSITIONS: Table<AgentInvocationStatus> = {
  PREPARED: ['SENT', 'CANCELLED', 'FAILED'],
  SENT: ['ACCEPTED', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'RETRY_WAIT'],
  RETRY_WAIT: ['SENT', 'CANCELLED', 'FAILED', 'UNKNOWN'],
  ACCEPTED: ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'],
  UNKNOWN: ['SUCCEEDED', 'FAILED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
};

export const ASSIGNMENT_TRANSITIONS: Table<AssignmentStatus> = {
  PROPOSED: ['ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED'],
  ACCEPTED: ['DISPATCHED', 'CANCELLED', 'REPLACED'],
  DISPATCHED: ['CANCELLED', 'REPLACED'],
  DECLINED: [],
  EXPIRED: [],
  CANCELLED: [],
  REPLACED: [],
};

export const STATE_MACHINES = {
  job: JOB_TRANSITIONS,
  run: RUN_TRANSITIONS,
  nodeRun: NODE_RUN_TRANSITIONS,
  invocation: INVOCATION_TRANSITIONS,
  assignment: ASSIGNMENT_TRANSITIONS,
} as const;
export type StateMachineName = keyof typeof STATE_MACHINES;

export function canTransition<M extends StateMachineName>(
  machine: M,
  from: string,
  to: string,
): boolean {
  const table = STATE_MACHINES[machine] as Record<string, readonly string[]>;
  return table[from]?.includes(to) ?? false;
}

/** 某状态集合中能转到 `to` 的来源状态（条件更新的 WHERE status IN (...)）。 */
export function sourcesOf<M extends StateMachineName>(machine: M, to: string): string[] {
  const table = STATE_MACHINES[machine] as Record<string, readonly string[]>;
  return Object.keys(table).filter((s) => table[s]!.includes(to));
}

export const RUN_TERMINAL: readonly RunStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
export const isRunTerminal = (s: string) => (RUN_TERMINAL as readonly string[]).includes(s);
/** 活跃任务（配额，REQ-012）。当前 Run 结果待核对的不计入：平台已不再执行它，冻结的积分仍占用余额。 */
export const ACTIVE_JOB_STATUSES: readonly JobStatus[] = ['QUEUED', 'RUNNING'];

export const JOB_STATUS_LABELS: Record<JobStatus, string> = {
  QUEUED: '排队中',
  RUNNING: '执行中',
  REVIEWING: '待验收',
  COMPLETED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
  DISPUTED: '争议中',
};

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  QUEUED: '排队中',
  RUNNING: '执行中',
  WAITING_EXTERNAL: '服务方处理中',
  RETRY_WAIT: '等待重试',
  CANCEL_REQUESTED: '取消中',
  UNKNOWN_OUTCOME: '结果待核对',
  SUCCEEDED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
};

// ───────────── 参数（待确认项 4 的假设值） ─────────────

export const JOB_LIMITS = {
  quoteTtlMs: 15 * 60_000,
  /** 网络尝试上限（含首次，REQ-008） */
  maxAttempts: 3,
  /** 轮询间隔上限 */
  maxPollIntervalMs: 60_000,
  /** 满载最长等待（REQ-006.01） */
  saturationWaitMs: 5 * 60_000,
  /** 满载时重新排队的间隔 */
  saturationRetryMs: 3_000,
  /**
   * 平台允许的最长执行期限（与版本 timeoutSeconds 取较小者）：等于异步超时硬上限 24 小时。
   * 版本超时在发布时已按部署配置校验，运行期只按硬上限截断（2026-12-25 长任务支持）。
   */
  maxDeadlineMs: 24 * 60 * 60_000,
  /** 同步输出文本存库上限（REQ-006.03） */
  maxOutputBytes: 256 * 1024,
  idempotencyTtlMs: 24 * 60 * 60_000,
  userMaxActiveJobs: 5,
  userMaxDailyJobs: 100,
  /** 附件（REQ-003） */
  attachmentMaxBytes: 10 * 1024 * 1024,
  attachmentUrlTtlMs: 15 * 60_000,
  attachmentOrphanTtlMs: 24 * 60 * 60_000,
  maxAttachments: 5,
} as const;

/** 技术重试退避：1 s、2 s…（± 20% 抖动），服务方 Retry-After 优先，上限 60 s。 */
export function retryDelayMs(attemptNo: number, retryAfterMs?: number, rand = Math.random): number {
  if (retryAfterMs !== undefined) return Math.min(Math.max(retryAfterMs, 0), 60_000);
  const base = 1000 * 2 ** Math.max(0, attemptNo - 1);
  return Math.round(Math.min(base * (0.8 + 0.4 * rand()), 60_000));
}

/** 轮询间隔：服务方建议值（已夹在 1–60 s）按查询次数增长 1.5 倍，上限 60 s。 */
export function pollDelayMs(pollAfterMs: number, pollCount: number): number {
  const grown = pollAfterMs * 1.5 ** Math.max(0, pollCount - 1);
  return Math.round(Math.min(Math.max(grown, 1000), JOB_LIMITS.maxPollIntervalMs));
}

// ───────────── 附件（REQ-003） ─────────────

export const ATTACHMENT_TYPES = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
} as const;

export interface AttachmentView {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  createdAt: string;
}

/** 服务版本声明的超时（秒）：limits.timeoutSeconds，其次快照里的 timeoutSeconds，默认 60（13 派发与 15 期限共用）。 */
export function agentTimeoutSeconds(limits: unknown, snapshot: unknown): number {
  const l = (limits ?? {}) as { timeoutSeconds?: unknown };
  const s = (snapshot ?? {}) as { timeoutSeconds?: unknown };
  if (typeof l.timeoutSeconds === 'number') return l.timeoutSeconds;
  return typeof s.timeoutSeconds === 'number' ? s.timeoutSeconds : 60;
}

// ───────────── 报价（REQ-001） ─────────────

const capabilityId = z.string().regex(/^[a-z]+(\.[a-z_]+)+$/, '能力 ID 格式不正确');

export const quoteRequestSchema = z
  .object({
    title: z.string().trim().min(1, '请填写标题').max(100, '标题最多 100 个字符'),
    description: z.string().trim().min(1, '请填写需求描述').max(10_000, '描述最多 10000 个字符'),
    mode: z.enum(['agent', 'auto', 'template'], '执行方式不正确'),
    agentId: z.string().uuid('服务 ID 不正确').optional(),
    /** 15：模板任务（mode = template）使用的工作流与版本（不填版本取最新） */
    workflowId: z.string().uuid('工作流 ID 不正确').optional(),
    workflowVersion: z.number().int().min(1).optional(),
    agentVersion: z.number().int().min(1).optional(),
    /** P0 自动匹配只支持单能力 */
    requiredCapabilities: z
      .array(capabilityId)
      .min(1)
      .max(1, 'P0 自动匹配只支持一个能力')
      .optional(),
    input: z.record(z.string(), z.unknown()),
    attachmentIds: z
      .array(z.string().uuid())
      .max(JOB_LIMITS.maxAttachments, `附件最多 ${JOB_LIMITS.maxAttachments} 个`)
      .refine((v) => new Set(v).size === v.length, '附件不能重复')
      .default([]),
    budgetCredits: z.number().int('预算必须是整数').min(0).max(10_000_000),
    deadline: z.string().datetime().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.mode === 'agent' && !v.agentId)
      ctx.addIssue({ code: 'custom', path: ['agentId'], message: '请选择服务' });
    if (v.mode === 'auto' && !v.requiredCapabilities?.length)
      ctx.addIssue({ code: 'custom', path: ['requiredCapabilities'], message: '请选择所需能力' });
    if (v.mode === 'template' && !v.workflowId)
      ctx.addIssue({ code: 'custom', path: ['workflowId'], message: '请选择工作流模板' });
  });
export type QuoteRequest = z.input<typeof quoteRequestSchema>;
export type QuoteRequestParsed = z.output<typeof quoteRequestSchema>;

export interface DataRecipient {
  agentId: string;
  agentName: string;
  developerName: string;
  dataPolicy: (typeof DATA_POLICIES)[number];
  /** 发送的输入字段名 */
  fields: string[];
  /** 发送的附件（文件名） */
  attachments: { id: string; filename: string }[];
  /** 15：模板任务中该接收方对应的节点，以及会收到的上游输出 */
  nodeId?: string;
  nodeLabel?: string;
  upstream?: { nodeId: string; nodeLabel: string; kind: 'text' | 'json' | 'artifacts' }[];
}

export interface QuoteAssignmentView {
  subtaskKey: string;
  /** 15：模板节点的展示名称 */
  label?: string;
  capabilityId: string;
  agentId: string;
  agentName: string;
  version: number;
  executionMode: (typeof EXECUTION_MODES)[number];
  serviceCredits: number;
  reasons: string[];
}

export interface QuoteCandidateView {
  agentId: string;
  agentName: string;
  version: number;
  totalCredits: number;
  score: number;
  reasons: string[];
  queued: boolean;
}

export interface QuoteView {
  quoteId: string;
  expiresAt: string;
  assignments: QuoteAssignmentView[];
  /** 自动匹配的其余候选（可选择指定其中之一重新报价） */
  alternatives: QuoteCandidateView[];
  serviceCredits: number;
  platformFeeCredits: number;
  quotedTotalCredits: number;
  feeRuleVersion: number;
  budgetCredits: number;
  availableCredits: number;
  dataRecipients: DataRecipient[];
  requiresConfirmation: true;
  /** 15：模板任务的工作流版本 */
  workflow?: { workflowId: string; versionId: string; version: number; name: string };
  /** 21：任务模式（指定服务的任务不提供“允许自动切换”，故障时只发确认请求） */
  mode: 'agent' | 'auto' | 'template';
}

/** 无候选（422 NO_MATCHING_AGENT）的详情：过滤原因统计，不虚构候选。 */
export interface NoMatchDetails {
  filtered: Partial<Record<MatchFilterReason, number>>;
  complete: boolean;
}

// ───────────── 受理（REQ-002） ─────────────

export const createJobSchema = z.object({
  quoteId: z.string().uuid(),
  budgetCredits: z.number().int().min(1).max(10_000_000),
  /** 用户确认的数据接收方（服务 ID），必须与报价完全一致 */
  confirmedDataRecipients: z.array(z.string().uuid()).min(1),
  /**
   * 21：原服务失败时允许平台自动切换到价格不高于原报价项、数据政策不更宽松的兼容服务
   * （同样的字段与附件会发给新服务）。默认不允许；指定服务的任务忽略此项（只生成确认请求）。
   */
  allowAutoSwitch: z.boolean().optional(),
});
export type CreateJobRequest = z.infer<typeof createJobSchema>;

export interface CreateJobResponse {
  jobId: string;
  runId: string;
  status: 'QUEUED';
  heldCredits: number;
  eventsUrl: string;
}

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const idempotencyKeySchema = z
  .string()
  .min(8, '幂等键至少 8 个字符')
  .max(128, '幂等键最多 128 个字符')
  .regex(/^[A-Za-z0-9._:-]+$/, '幂等键只能包含字母、数字与 . _ : -');

// ───────────── 事件（REQ-011，PRD §11.3） ─────────────

export const RUN_EVENT_TYPES = [
  'job.queued',
  'assignment.accepted',
  'node.ready',
  'run.started',
  'node.started',
  'invocation.sent',
  'invocation.accepted',
  'invocation.waiting',
  'invocation.retrying',
  'invocation.uncertain',
  'node.completed',
  'node.failed',
  'node.cancelled',
  'run.cancel_requested',
  'run.succeeded',
  'run.failed',
  'run.cancelled',
  'run.unknown_outcome',
  'credit.updated',
  'invocation.late_result',
  // 14：产物处理中（调用已成功、节点等待产物入库）与产物可用
  'node.artifacts_processing',
  'artifact.created',
  // 15：工作流节点跳过（上游必需节点失败或 Run 已停止）
  'node.skipped',
  // 16：进入待验收（部分交付）、验收通过、拒绝、人工关闭（全额退还）、重做开始（记在旧 Run 上）
  'job.reviewing',
  'job.completed',
  'job.rejected',
  'job.closed',
  'job.redo',
  // 18：人工核对结果不明的调用（判定失败生效、查到成功结果生效、核对未生效）
  'invocation.reconciled',
  // 20：已向服务方发出取消请求；服务方推送的流式片段（合并后）与超出上限的提示
  'invocation.cancel_sent',
  'message.delta',
  'message.delta_truncated',
  // 21：节点自动切换到新服务；生成切换确认请求；确认、拒绝或过期
  'node.switched',
  'node.switch_requested',
  'node.switch_resolved',
] as const;
export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

/** 事件载荷只含授权摘要：状态、错误码与说明、次数、金额，不含外部原始响应与凭据。 */
export const runEventPayloadSchema = z
  .object({
    status: z.string().optional(),
    nodeId: z.string().optional(),
    attemptNo: z.number().int().optional(),
    pollCount: z.number().int().optional(),
    errorCode: z.string().optional(),
    message: z.string().max(500).optional(),
    retryInMs: z.number().int().optional(),
    credits: z.number().int().optional(),
    /** 14：产物（只引用已入库的授权产物 ID） */
    artifactId: z.string().uuid().optional(),
    count: z.number().int().optional(),
    /** 16：结算时释放的积分、重做创建的新 Run */
    releasedCredits: z.number().int().optional(),
    runId: z.string().uuid().optional(),
    /** 20：合并后的流式片段文本（服务方声明允许流式，单事件 ≤ 4 KB） */
    text: z.string().max(8192).optional(),
    /** 21：切换前后的服务（名称为展示用摘要）与切换确认请求 */
    fromAgentId: z.string().uuid().optional(),
    toAgentId: z.string().uuid().optional(),
    agentName: z.string().max(200).optional(),
    switchRequestId: z.string().uuid().optional(),
  })
  .strict();
export type RunEventPayload = z.infer<typeof runEventPayloadSchema>;

export interface RunEventView {
  seq: number;
  type: RunEventType;
  payload: RunEventPayload;
  createdAt: string;
}

/** Redis 通知频道：事件提交后发布最新序号（14 SSE 订阅）。 */
export const runChannel = (runId: string) => `run:${runId}`;

// ───────────── 队列载荷（REQ-005：只含 ID 与版本引用） ─────────────

export type DispatchJobData = { kind: 'dispatch'; nodeRunId: string };
export type StatusJobData = { kind: 'status'; invocationId: string; pollNo: number };
export type ArtifactIngestJobData = { kind: 'artifact-ingest'; nodeRunId: string };
export type RecoveryJobData = { kind: 'tick' };
/** 15：工作流编排（受理后启动、节点终态后推进；载荷只含 Run ID） */
export type WorkflowControlJobData =
  | { kind: 'advance'; runId: string }
  /** 21：节点确定未交付后的故障切换（事务外匹配，再在 Run 行锁内复核并切换、请求确认或按失败收尾） */
  | FailoverJobData;
export type FailoverJobData = { kind: 'failover'; nodeRunId: string; invocationId: string };
/** 18：判定成功的核对，向服务方查询一次结果（与状态查询同一队列） */
export type ReconcileJobData = { kind: 'reconcile'; reconciliationId: string };
/** 09：接口测试的后台端到端查询（与状态查询同一队列；载荷只含测试记录 ID 与序号） */
export type AgentTestStatusJobData = { kind: 'agent-test'; recordId: string; pollNo: number };

/** 20：处理一条回调 Inbox 事件（载荷只含 Inbox 行 ID） */
export type WebhookJobData = { kind: 'webhook'; webhookEventId: string };
/** 20：合并刷写某次调用的流式片段 */
export type DeltaFlushJobData = { kind: 'delta-flush'; invocationId: string };
/** 20：向服务方发出取消请求（attemptNo 从 1 开始，暂时失败最多 3 次） */
export type RemoteCancelJobData = { kind: 'cancel'; invocationId: string; attemptNo: number };
/** 21：调用结果写入后重新评估该 Agent 的熔断状态 */
export type BreakerJobData = { kind: 'breaker'; agentId: string };

export const OUTBOX_TOPICS = [
  'agent-dispatch',
  'agent-status',
  'artifact-ingest',
  'settlement',
  'workflow-control',
  'invocation-reconcile',
  'agent-test-status',
  'agent-webhook',
  'node-failover',
  'agent-cancel',
  'agent-breaker',
] as const;
export type OutboxTopic = (typeof OUTBOX_TOPICS)[number];

/** BullMQ jobId：由 Outbox 事件 ID 稳定映射（无分隔歧义），重复投递同一事件被队列去重。 */
export const outboxJobId = (outboxId: string) => `ob_${outboxId}`;

// ───────────── 查询（REQ-014） ─────────────

export const jobListQuerySchema = z.object({
  keyword: z.string().trim().max(100).optional(),
  status: z.enum(JOB_STATUSES).optional(),
  /** 17：按当前 Run 状态筛选（工作台“等待外部结果”卡片 = status=RUNNING&runStatus=WAITING_EXTERNAL） */
  runStatus: z.enum(RUN_STATUSES).optional(),
  agentId: z.string().uuid().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type JobListQuery = z.infer<typeof jobListQuerySchema>;

export interface JobSummaryView {
  id: string;
  title: string;
  status: JobStatus;
  /** 当前 Run 的状态：Job 停在“执行中”时据此区分结果待核对、取消中（CR 第 3 轮 N-05） */
  currentRunStatus: RunStatus | null;
  mode: 'agent' | 'auto' | 'template';
  agentNames: string[];
  budgetCredits: number;
  quotedTotalCredits: number;
  createdAt: string;
  updatedAt: string;
}

export interface JobListView {
  items: JobSummaryView[];
  nextCursor: string | null;
  /** 17：符合筛选条件的总数（不受分页影响），与工作台卡片一致 */
  total: number;
}

export interface InvocationAttemptView {
  attemptNo: number;
  statusCode: number | null;
  errorClass: string | null;
  errorCode: string | null;
  latencyMs: number | null;
  startedAt: string;
}

export interface InvocationView {
  id: string;
  status: AgentInvocationStatus;
  externalTaskId: string | null;
  pollCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: InvocationAttemptView[];
}

export interface NodeRunView {
  id: string;
  nodeKey: string;
  capabilityId: string;
  agentId: string;
  agentName: string;
  version: number;
  status: NodeRunStatus;
  outputText: string | null;
  artifacts: { type: string; mimeType: string; name: string | null; size: number | null }[];
  simulated: boolean | null;
  /** 14：调用已成功、产物入库中（节点子状态“产物处理中”） */
  processingArtifacts: boolean;
  /** 15：模板节点的展示名称与是否必需 */
  label: string | null;
  required: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  invocation: InvocationView | null;
  /** 21：已切换次数，以及切换前失败的原调用（保留可查，按时间先后） */
  switchCount: number;
  replacedInvocations: ReplacedInvocationView[];
}

/** 21：故障切换前失败的原调用 */
export interface ReplacedInvocationView {
  id: string;
  agentId: string;
  agentName: string;
  version: number;
  status: AgentInvocationStatus;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface RunCostView {
  quotedTotal: number;
  held: number;
  holdStatus: string;
  settled: number;
  released: number;
}

export interface RunView {
  id: string;
  jobId: string;
  runNo: number;
  status: RunStatus;
  errorCode: string | null;
  errorMessage: string | null;
  /** 取消已请求但服务方可能仍在执行（REQ-009 诚实标注） */
  externalMayStillRun: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  cost: RunCostView;
  nodes: NodeRunView[];
  events: RunEventView[];
  /** 14 REQ-003：快照对应的最新事件序号，客户端以 after=lastSeq 继续订阅 */
  lastSeq: number;
  /** 14：已入库（CLEAN）的产物 */
  artifacts: ArtifactView[];
  /** 15：模板任务的冻结工作流（单服务任务为 null） */
  workflow: RunWorkflowView | null;
  /** 21：切换确认请求（含已处理的） */
  switchRequests: SwitchRequestView[];
}

export interface AssignmentView {
  id: string;
  runId: string;
  subtaskKey: string;
  capabilityId: string;
  agentId: string;
  agentName: string;
  version: number;
  status: AssignmentStatus;
  score: number | null;
  reasons: string[];
}

export interface JobDetailView extends JobSummaryView {
  description: string;
  input: Record<string, unknown>;
  attachments: AttachmentView[];
  currentRunId: string | null;
  assignments: AssignmentView[];
  runs: {
    id: string;
    runNo: number;
    status: RunStatus;
    createdAt: string;
    finishedAt: string | null;
  }[];
  /** 可取消（当前 Run 未终态）与可重新执行（FAILED / CANCELLED） */
  canCancel: boolean;
  canRetry: boolean;
}
