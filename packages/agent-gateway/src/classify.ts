import { protocolFailureSchema } from '@agent-studio/contracts';
import { OutboundError } from './transport/errors';
import type { AgentReportedError, FailureClass, FailureCode, InvocationFailure } from './types';
import { redactText } from './redact';

export interface ClassifyContext {
  /** 服务方支持幂等（同键重试安全） */
  idempotent: boolean;
  /** 本次请求使用的凭据：出现在外部消息中时脱敏 */
  secrets?: readonly string[];
}

/** 组装失败结果并计算是否允许用同一幂等键自动重试。 */
export function failure(
  cls: FailureClass,
  code: FailureCode,
  message: string,
  mayHaveExecuted: boolean,
  ctx: ClassifyContext,
  extra: Partial<InvocationFailure> = {},
): InvocationFailure {
  // 未执行的暂时失败可直接重试；可能已执行时只有服务方支持幂等才能用同键重试（PRD §8.7、§8.8）
  const autoRetry =
    (cls === 'RETRYABLE' && (!mayHaveExecuted || ctx.idempotent)) ||
    (cls === 'UNKNOWN' && ctx.idempotent && code !== 'INVOCATION_ABORTED');
  return { kind: 'failed', class: cls, code, message, mayHaveExecuted, autoRetry, ...extra };
}

/** Retry-After：秒数或 HTTP 日期；上限 1 小时。 */
export function parseRetryAfter(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else {
    const at = Date.parse(v);
    if (Number.isNaN(at)) return undefined;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), 3_600_000);
}

/** 服务方错误结构（仅参考），消息截断与脱敏。 */
export function agentErrorOf(
  body: unknown,
  secrets: readonly string[] = [],
): AgentReportedError | undefined {
  const parsed = protocolFailureSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const e = parsed.data.error;
  return { code: e.code, message: redactText(e.message, secrets), retryable: e.retryable };
}

/** 非成功 HTTP 状态的分类（PRD §8.7）。 */
export function classifyHttpStatus(
  status: number,
  body: unknown,
  headers: Record<string, string>,
  ctx: ClassifyContext,
): InvocationFailure {
  const agentError = agentErrorOf(body, ctx.secrets);
  const extra = { httpStatus: status, ...(agentError ? { agentError } : {}) };
  if (status === 400 || status === 422)
    return failure('FAILED_PERMANENT', 'AGENT_INPUT_REJECTED', '服务拒绝了输入', false, ctx, extra);
  if (status === 401 || status === 403)
    return failure(
      'FAILED_PERMANENT',
      'AGENT_AUTH_FAILED',
      '服务鉴权失败，请检查服务凭据',
      false,
      ctx,
      {
        ...extra,
        credentialAlert: true,
      },
    );
  if (status === 404 || status === 410)
    return failure(
      'FAILED_PERMANENT',
      'AGENT_ENDPOINT_GONE',
      '服务地址不存在或已下线',
      false,
      ctx,
      extra,
    );
  if (status === 409)
    return failure(
      'CONFLICT',
      'IDEMPOTENCY_CONFLICT',
      '幂等键冲突：同一调用的输入不一致',
      false,
      ctx,
      extra,
    );
  if (status === 429 || status === 503) {
    // PRD §8.7：只有“明确未受理证据”才能按退避重试；服务方的 retryable 与幂等声明都不能证明未执行，
    // 因此一律标记可能已执行，是否允许同键重试由 autoRetry（幂等）决定
    const retryAfterMs = parseRetryAfter(headers['retry-after']);
    return failure(
      'RETRYABLE',
      status === 429 ? 'AGENT_RATE_LIMITED' : 'AGENT_UNAVAILABLE',
      status === 429 ? '服务限流，请稍后重试' : '服务暂时不可用',
      true,
      ctx,
      { ...extra, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
    );
  }
  if (status >= 500)
    return failure(
      'UNKNOWN',
      'AGENT_SERVER_ERROR',
      `服务内部错误（HTTP ${status}），结果不明`,
      true,
      ctx,
      extra,
    );
  if (status >= 400)
    return failure(
      'FAILED_PERMANENT',
      'AGENT_REQUEST_REJECTED',
      `服务拒绝了请求（HTTP ${status}）`,
      false,
      ctx,
      extra,
    );
  return failure(
    'PROTOCOL_ERROR',
    'AGENT_PROTOCOL_ERROR',
    `服务返回了协议外的状态码 ${status}`,
    true,
    ctx,
    extra,
  );
}

/** 出站层错误的分类：请求未发出的失败可以安全重试；已发出的结果不明。 */
export function classifyOutboundError(err: OutboundError, ctx: ClassifyContext): InvocationFailure {
  switch (err.code) {
    case 'URL_REJECTED':
    case 'ADDRESS_REJECTED':
      return failure(
        'FAILED_PERMANENT',
        'OUTBOUND_BLOCKED',
        `出站地址被拒绝：${err.message}`,
        false,
        ctx,
      );
    case 'DNS_FAILED':
    case 'CONNECT_FAILED':
      return err.requestSent
        ? failure('UNKNOWN', 'AGENT_NETWORK_ERROR', '连接中断，结果不明', true, ctx)
        : failure('RETRYABLE', 'AGENT_UNREACHABLE', `无法连接服务：${err.message}`, false, ctx);
    case 'TIMEOUT':
      return err.requestSent
        ? failure('UNKNOWN', 'AGENT_TIMEOUT', '服务响应超时，结果不明', true, ctx)
        : failure('RETRYABLE', 'AGENT_UNREACHABLE', '连接服务超时', false, ctx);
    case 'NETWORK_ERROR':
      return failure('UNKNOWN', 'AGENT_NETWORK_ERROR', '连接中断，结果不明', true, ctx);
    case 'REDIRECT':
    case 'RESPONSE_TOO_LARGE':
      return failure('PROTOCOL_ERROR', 'AGENT_PROTOCOL_ERROR', err.message, true, ctx);
    case 'ABORTED':
      return err.requestSent
        ? failure('UNKNOWN', 'INVOCATION_ABORTED', '调用已取消，服务可能已开始执行', true, ctx)
        : failure('FAILED_PERMANENT', 'INVOCATION_ABORTED', '调用已取消', false, ctx);
  }
}

export function classifyError(err: unknown, ctx: ClassifyContext): InvocationFailure {
  if (err instanceof OutboundError) return classifyOutboundError(err, ctx);
  return failure('UNKNOWN', 'AGENT_NETWORK_ERROR', '调用异常，结果不明', true, ctx);
}
