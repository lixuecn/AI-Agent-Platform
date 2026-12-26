import { PROTOCOL_VERSION } from '@agent-studio/contracts';
import { classifyError, classifyHttpStatus, failure } from '../classify';
import { redactText } from '../redact';
import { MAX_CALL_RESPONSE_BYTES } from '../transport/safe-client';
import type {
  CancelOutcome,
  InvocationOutcome,
  InvokeParams,
  StatusOutcome,
  StatusParams,
} from '../types';
import {
  ACCEPT_TIMEOUT_MS,
  acceptOutput,
  type AdapterContext,
  clampPollAfter,
  describeZodIssues,
  parseJson,
  protocolError,
  schemasFor,
  STATUS_TIMEOUT_MS,
} from './common';

/** 发给服务方的请求体（05 契约）：只含任务所需数据，不含用户会话或平台令牌。 */
export function buildInvocationBody(p: InvokeParams) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    jobId: p.jobId,
    runId: p.runId,
    nodeId: p.nodeId,
    invocationId: p.invocationId,
    agentVersion: p.target.version,
    input: p.input,
    attachments: p.attachments ?? [],
    limits: { timeoutSeconds: p.target.timeoutSeconds },
    callback: null,
  };
}

export function buildHeaders(
  token: string,
  requestId: string,
  idempotencyKey?: string,
): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'x-request-id': requestId,
    accept: 'application/json',
    ...(idempotencyKey
      ? { 'idempotency-key': idempotencyKey, 'content-type': 'application/json' }
      : {}),
  };
}

/** marketplace-http-v1 执行（09 REQ-002.02）。 */
export async function executeHttpV1(
  p: InvokeParams,
  ctx: AdapterContext,
): Promise<InvocationOutcome> {
  const { target } = p;
  const schemas = schemasFor(ctx.client);
  let res;
  try {
    res = await ctx.client.request({
      method: 'POST',
      url: target.executeUrl,
      headers: buildHeaders(ctx.token, p.requestId, p.idempotencyKey),
      body: JSON.stringify(buildInvocationBody(p)),
      timeoutMs: target.executionMode === 'sync' ? target.timeoutSeconds * 1000 : ACCEPT_TIMEOUT_MS,
      maxBytes: MAX_CALL_RESPONSE_BYTES,
      signal: p.signal,
    });
  } catch (err) {
    return classifyError(err, ctx.classify);
  }
  const json = parseJson(res.body);
  if (res.status === 200 || res.status === 202) {
    if (!json.ok) return protocolError(`HTTP ${res.status} 的响应不是合法 JSON`, ctx);
    if (res.status === 200) {
      const parsed = schemas.syncResult.safeParse(json.value);
      if (!parsed.success)
        return protocolError(`同步结果不符合协议：${describeZodIssues(parsed.error)}`, ctx);
      if (parsed.data.invocationId !== p.invocationId)
        return protocolError('同步结果的 invocationId 与请求不一致', ctx);
      return acceptOutput(target, parsed.data.output, parsed.data.usage, ctx);
    }
    if (target.executionMode !== 'async')
      return protocolError('同步模式的服务返回了 202（与注册的执行模式不符）', ctx);
    const parsed = schemas.asyncAccepted.safeParse(json.value);
    if (!parsed.success)
      return protocolError(`受理结果不符合协议：${describeZodIssues(parsed.error)}`, ctx);
    if (parsed.data.invocationId !== p.invocationId)
      return protocolError('受理结果的 invocationId 与请求不一致', ctx);
    return {
      kind: 'accepted',
      externalTaskId: parsed.data.externalTaskId,
      pollAfterMs: clampPollAfter(parsed.data.pollAfterMs),
    };
  }
  return classifyHttpStatus(
    res.status,
    json.ok ? json.value : undefined,
    res.headers,
    ctx.classify,
  );
}

/** 状态查询地址：只用注册的模板填入编码后的 externalTaskId，忽略响应中的任何 URL。 */
export function statusUrl(template: string, externalTaskId: string): string {
  return template.replace('{externalTaskId}', encodeURIComponent(externalTaskId));
}

export async function queryStatusHttpV1(
  p: StatusParams,
  ctx: AdapterContext,
): Promise<StatusOutcome> {
  const { target } = p;
  if (!target.statusUrlTemplate)
    return failure(
      'FAILED_PERMANENT',
      'AGENT_ENDPOINT_GONE',
      '未注册状态查询地址',
      false,
      ctx.classify,
    );
  let res;
  try {
    res = await ctx.client.request({
      method: 'GET',
      url: statusUrl(target.statusUrlTemplate, p.externalTaskId),
      headers: buildHeaders(ctx.token, p.requestId),
      timeoutMs: STATUS_TIMEOUT_MS,
      maxBytes: MAX_CALL_RESPONSE_BYTES,
      signal: p.signal,
    });
  } catch (err) {
    // 状态查询是只读请求：失败不影响任务本身，按暂时失败处理
    const f = classifyError(err, { ...ctx.classify, idempotent: true });
    return f.class === 'UNKNOWN' ? { ...f, class: 'RETRYABLE', autoRetry: true } : f;
  }
  const json = parseJson(res.body);
  if (res.status !== 200)
    return classifyHttpStatus(res.status, json.ok ? json.value : undefined, res.headers, {
      ...ctx.classify,
      idempotent: true,
    });
  if (!json.ok) return protocolError('状态响应不是合法 JSON', ctx);
  const parsed = schemasFor(ctx.client).taskStatus.safeParse(json.value);
  if (!parsed.success)
    return protocolError(`状态响应不符合协议：${describeZodIssues(parsed.error)}`, ctx);
  const s = parsed.data;
  if (s.externalTaskId !== p.externalTaskId || s.invocationId !== p.invocationId)
    return protocolError('状态中的 externalTaskId / invocationId 与受理结果不一致', ctx);
  switch (s.status) {
    case 'ACCEPTED':
    case 'RUNNING':
      return { kind: 'running', status: s.status };
    case 'SUCCEEDED':
      return acceptOutput(target, s.output, s.usage, ctx);
    case 'FAILED':
      return failure(
        'FAILED_PERMANENT',
        'AGENT_TASK_FAILED',
        '服务报告任务失败',
        true,
        ctx.classify,
        {
          agentError: {
            code: s.error.code,
            message: redactText(s.error.message, ctx.classify.secrets),
            retryable: s.error.retryable,
          },
        },
      );
    case 'CANCELLED':
      return failure(
        'FAILED_PERMANENT',
        'AGENT_TASK_CANCELLED',
        '服务报告任务已取消',
        true,
        ctx.classify,
      );
  }
}

/**
 * 远程取消（20 REQ-005，PRD §8.1）：POST 注册的取消地址（只填入编码后的 externalTaskId），使用同一凭据与受控出站。
 * 2xx 表示服务方已接收取消请求；终态仍需状态查询确认。
 */
export async function cancelHttpV1(p: StatusParams, ctx: AdapterContext): Promise<CancelOutcome> {
  const { target } = p;
  if (!target.cancelUrlTemplate)
    return failure(
      'FAILED_PERMANENT',
      'AGENT_ENDPOINT_GONE',
      '未注册取消地址',
      false,
      ctx.classify,
    );
  let res;
  try {
    res = await ctx.client.request({
      method: 'POST',
      url: statusUrl(target.cancelUrlTemplate, p.externalTaskId),
      headers: buildHeaders(ctx.token, p.requestId, `${p.invocationId}:cancel`),
      body: JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        invocationId: p.invocationId,
        externalTaskId: p.externalTaskId,
      }),
      timeoutMs: STATUS_TIMEOUT_MS,
      maxBytes: MAX_CALL_RESPONSE_BYTES,
      signal: p.signal,
    });
  } catch (err) {
    // 取消可安全重复发送：网络失败按暂时失败处理
    const f = classifyError(err, { ...ctx.classify, idempotent: true });
    return f.class === 'UNKNOWN' ? { ...f, class: 'RETRYABLE', autoRetry: true } : f;
  }
  if (res.status >= 200 && res.status < 300) return { kind: 'requested', httpStatus: res.status };
  const json = parseJson(res.body);
  return classifyHttpStatus(res.status, json.ok ? json.value : undefined, res.headers, {
    ...ctx.classify,
    idempotent: true,
  });
}
