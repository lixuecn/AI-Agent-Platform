import { createAgentProtocolSchemas, type ProtocolArtifact } from '@agent-studio/contracts';
import { failure, type ClassifyContext } from '../classify';
import { schemaIssues } from '../schema';
import type { SafeHttpClient } from '../transport/safe-client';
import type { GatewayTarget, InvocationFailure, InvocationSucceeded } from '../types';

/** 平台对 pollAfterMs 的上下限（requirements 待确认项 2）。 */
export const POLL_AFTER_MIN_MS = 1_000;
export const POLL_AFTER_MAX_MS = 60_000;
export const POLL_AFTER_DEFAULT_MS = 3_000;
/** 异步受理与状态查询的单次请求时限。 */
export const ACCEPT_TIMEOUT_MS = 30_000;
export const STATUS_TIMEOUT_MS = 15_000;

export const clampPollAfter = (ms: number | undefined) =>
  Math.min(POLL_AFTER_MAX_MS, Math.max(POLL_AFTER_MIN_MS, ms ?? POLL_AFTER_DEFAULT_MS));

export interface AdapterContext {
  client: SafeHttpClient;
  token: string;
  classify: ClassifyContext;
}

export const schemasFor = (client: SafeHttpClient) =>
  createAgentProtocolSchemas({ allowInsecureUrls: client.policy.allowInsecure });

export function parseJson(body: Buffer): { ok: true; value: unknown } | { ok: false } {
  if (body.length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(body.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

export function protocolError(message: string, ctx: AdapterContext): InvocationFailure {
  return failure('PROTOCOL_ERROR', 'AGENT_PROTOCOL_ERROR', message, true, ctx.classify);
}

/**
 * 成功输出的最终校验（AT-13：不直接信任原始数据）：符合版本 outputSchema，产物类型在注册的允许范围内。
 * 产物 URL 不可信，只记录元数据，下载由 14 经隔离下载器完成。
 */
export function acceptOutput(
  target: GatewayTarget,
  output: InvocationSucceeded['output'],
  usage: Record<string, unknown> | undefined,
  ctx: AdapterContext,
): InvocationSucceeded | InvocationFailure {
  const issues = schemaIssues(target.outputSchema, output);
  if (issues.length > 0)
    return failure(
      'PROTOCOL_ERROR',
      'AGENT_OUTPUT_INVALID',
      `输出不符合 outputSchema：${issues.join('；')}`,
      true,
      ctx.classify,
    );
  const bad = output.artifacts.filter(
    (a: ProtocolArtifact) => !target.allowedArtifactTypes.includes(a.type),
  );
  if (bad.length > 0)
    return failure(
      'PROTOCOL_ERROR',
      'AGENT_OUTPUT_INVALID',
      `产物类型不在允许范围内：${[...new Set(bad.map((a) => a.type))].join('、')}`,
      true,
      ctx.classify,
    );
  return {
    kind: 'succeeded',
    output,
    ...(usage ? { usage } : {}),
    // 协议未给出明确标记（如 legacy-messages）时为 null：页面显示“未声明”，不当作真实结果
    simulated: typeof output.simulated === 'boolean' ? output.simulated : null,
  };
}

export function describeZodIssues(err: { issues: { path: PropertyKey[]; message: string }[] }) {
  return err.issues
    .slice(0, 3)
    .map((i) => `${i.path.map(String).join('.') || '(根)'}：${i.message}`)
    .join('；');
}
