import type { AgentProtocol, ProtocolArtifact, ProtocolAttachment } from '@agent-studio/contracts';

/** 网关调用的目标：来自冻结的 Agent 版本（13 调度）或当前草稿（接口测试）。 */
export interface GatewayTarget {
  agentId: string;
  /** 草稿测试时为 null */
  agentVersionId: string | null;
  /** 协议请求体中的版本号；草稿测试时为下一个版本号 */
  version: number;
  protocolVersion: AgentProtocol;
  executionMode: 'sync' | 'async';
  executeUrl: string;
  statusUrlTemplate: string | null;
  /** 20：注册的取消地址模板（未声明时不支持远程取消） */
  cancelUrlTemplate?: string | null;
  inputSchema: unknown;
  outputSchema: unknown;
  allowedArtifactTypes: readonly string[];
  timeoutSeconds: number;
  /** 服务方是否声明支持幂等（legacy-messages 一律视为不支持） */
  idempotencySupported: boolean;
}

/** 失败分类（09 REQ-003，PRD §8.7）。 */
export type FailureClass =
  /** 不可重试：输入、鉴权、地址失效等 */
  | 'FAILED_PERMANENT'
  /** 幂等冲突：核对同键输入，不自动换键 */
  | 'CONFLICT'
  /** 暂时失败：按 Retry-After / 退避重试 */
  | 'RETRYABLE'
  /** 结果不明：对方可能已经执行 */
  | 'UNKNOWN'
  /** 2xx 但响应不符合协议 */
  | 'PROTOCOL_ERROR';

export type FailureCode =
  | 'CONSENT_REQUIRED'
  | 'INPUT_INVALID'
  | 'CREDENTIAL_UNAVAILABLE'
  | 'OUTBOUND_BLOCKED'
  | 'AGENT_UNREACHABLE'
  | 'AGENT_INPUT_REJECTED'
  | 'AGENT_REQUEST_REJECTED'
  | 'AGENT_AUTH_FAILED'
  | 'AGENT_ENDPOINT_GONE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'AGENT_RATE_LIMITED'
  | 'AGENT_UNAVAILABLE'
  | 'AGENT_SERVER_ERROR'
  | 'AGENT_TIMEOUT'
  | 'AGENT_NETWORK_ERROR'
  | 'AGENT_PROTOCOL_ERROR'
  | 'AGENT_OUTPUT_INVALID'
  | 'AGENT_TASK_FAILED'
  | 'AGENT_TASK_CANCELLED'
  | 'INVOCATION_ABORTED'
  /** 20：终态回调与状态查询结果不一致（转人工核对） */
  | 'WEBHOOK_CONFLICT';

/** 服务方返回的错误：仅作参考，消息已截断与脱敏。 */
export interface AgentReportedError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface InvocationFailure {
  kind: 'failed';
  class: FailureClass;
  code: FailureCode;
  /** 平台生成的说明（可展示） */
  message: string;
  /** 对方可能已经执行：不能当作未执行处理 */
  mayHaveExecuted: boolean;
  /** 调用方可以用同一幂等键自动重试 */
  autoRetry: boolean;
  retryAfterMs?: number;
  httpStatus?: number;
  agentError?: AgentReportedError;
  /** 401/403：提示检查凭据（10/26 告警） */
  credentialAlert?: boolean;
}

export interface InvocationSucceeded {
  kind: 'succeeded';
  output: { text: string; artifacts: ProtocolArtifact[]; simulated?: boolean } & Record<
    string,
    unknown
  >;
  usage?: Record<string, unknown>;
  /** true：模拟（mock）；false：真实（live）；null：服务未声明 */
  simulated: boolean | null;
}

export interface InvocationAccepted {
  kind: 'accepted';
  externalTaskId: string;
  /** 已夹在平台上下限内 */
  pollAfterMs: number;
}

export interface InvocationRunning {
  kind: 'running';
  status: 'ACCEPTED' | 'RUNNING';
}

export type InvocationOutcome = InvocationSucceeded | InvocationAccepted | InvocationFailure;

/** 20：取消请求已被服务方接收（取消只是请求，终态仍以状态查询确认） */
export interface CancelRequested {
  kind: 'requested';
  httpStatus: number;
}
export type CancelOutcome = CancelRequested | InvocationFailure;
export type StatusOutcome = InvocationSucceeded | InvocationRunning | InvocationFailure;

export interface InvokeParams {
  target: GatewayTarget;
  invocationId: string;
  idempotencyKey: string;
  requestId: string;
  input: Record<string, unknown>;
  attachments?: ProtocolAttachment[];
  jobId: string;
  runId: string;
  nodeId: string;
  /** 13 记录的“用户已确认把数据发给该外部服务”；未确认时网关拒绝外发 */
  outboundConsent: boolean;
  signal?: AbortSignal;
}

export interface StatusParams {
  target: GatewayTarget;
  invocationId: string;
  externalTaskId: string;
  requestId: string;
  signal?: AbortSignal;
}

/** 08 凭据端口：只在调用瞬间解密，返回值不得写入日志、事件或数据库。 */
export interface SecretLike {
  reveal(): string;
}
export interface CredentialResolver {
  resolve(target: GatewayTarget): Promise<{ authType: string; secret: SecretLike }>;
}
