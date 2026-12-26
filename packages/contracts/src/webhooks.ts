import { z } from 'zod';

/** 20 回调签名密钥（REQ-001）：开发者中心视图。明文只出现在生成/轮换的响应中。 */
export interface WebhookSecretView {
  /** 平台固定回调地址（服务方配置到自己的服务里） */
  webhookUrl: string;
  /** 当前密钥版本，未生成为 0（轮换时回传） */
  version: number;
  current: { version: number; maskedTail: string; createdAt: string } | null;
  /** 轮换宽限期内仍可验签的旧密钥 */
  previous: { version: number; maskedTail: string; validUntil: string } | null;
}

export interface WebhookSecretCreated extends WebhookSecretView {
  /** 明文密钥：只返回这一次 */
  secret: string;
}

export const rotateWebhookSecretSchema = z
  .object({ expectedVersion: z.number().int().min(0) })
  .strict();
export type RotateWebhookSecretInput = z.infer<typeof rotateWebhookSecretSchema>;

/** 回调宽限期（小时）：页面说明用 */
export const WEBHOOK_SECRET_GRACE_HOURS = 24;

/** 流式片段（20 REQ-004，待确认项 1 的假设值）。 */
export const STREAM_DELTA_LIMITS = {
  /** 未刷写片段累计达到该字节数时立即刷写 */
  flushBytes: 2 * 1024,
  /** 否则在首个片段到达后这么久刷写 */
  flushDelayMs: 500,
  /** 单个 message.delta 事件的文本字节上限 */
  maxEventBytes: 4 * 1024,
  /** 单个 Run 累计上限 */
  maxRunBytes: 256 * 1024,
} as const;

export const webhookUrlFor = (publicApiBaseUrl: string, agentId: string) =>
  `${publicApiBaseUrl.replace(/\/+$/, '')}/webhooks/agent/${agentId}`;
