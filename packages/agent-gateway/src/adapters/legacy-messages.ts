import { classifyError, classifyHttpStatus, failure } from '../classify';
import { MAX_CALL_RESPONSE_BYTES } from '../transport/safe-client';
import type { InvocationOutcome, InvokeParams } from '../types';
import {
  acceptOutput,
  type AdapterContext,
  describeZodIssues,
  parseJson,
  protocolError,
  schemasFor,
} from './common';
import { buildHeaders } from './marketplace-http-v1';

/** legacy-messages 的输入映射（requirements 待确认项 3）：取 input.prompt，缺失时取 input.text。 */
export function legacyContent(input: Record<string, unknown>): string | null {
  const v = typeof input.prompt === 'string' && input.prompt.trim() ? input.prompt : input.text;
  return typeof v === 'string' && v.trim() ? v : null;
}

/**
 * legacy-messages（09 REQ-002.03，PRD §8.8）：{messages} → {text}。
 * 不提供幂等、异步与取消保证：调用方传入的 classify.idempotent 必须为 false，结果不明时不自动重试。
 */
export async function executeLegacy(
  p: InvokeParams,
  ctx: AdapterContext,
): Promise<InvocationOutcome> {
  const content = legacyContent(p.input);
  if (!content)
    return failure(
      'FAILED_PERMANENT',
      'INPUT_INVALID',
      'legacy-messages 服务需要 input.prompt 或 input.text',
      false,
      ctx.classify,
    );
  let res;
  try {
    res = await ctx.client.request({
      method: 'POST',
      url: p.target.executeUrl,
      headers: buildHeaders(ctx.token, p.requestId, p.idempotencyKey),
      body: JSON.stringify({ messages: [{ role: 'user', content }] }),
      timeoutMs: p.target.timeoutSeconds * 1000,
      maxBytes: MAX_CALL_RESPONSE_BYTES,
      signal: p.signal,
    });
  } catch (err) {
    return classifyError(err, ctx.classify);
  }
  const json = parseJson(res.body);
  if (res.status !== 200)
    return classifyHttpStatus(
      res.status,
      json.ok ? json.value : undefined,
      res.headers,
      ctx.classify,
    );
  if (!json.ok) return protocolError('响应不是合法 JSON', ctx);
  const parsed = schemasFor(ctx.client).legacyMessagesResponse.safeParse(json.value);
  if (!parsed.success)
    return protocolError(
      `响应不符合 legacy-messages 格式：${describeZodIssues(parsed.error)}`,
      ctx,
    );
  // 只转换 text；不解析其中的 Markdown 外部资源（PRD §8.8）
  return acceptOutput(p.target, { text: parsed.data.text, artifacts: [] }, undefined, ctx);
}
