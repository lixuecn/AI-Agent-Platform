import { createHmac, timingSafeEqual } from 'node:crypto';
import { WEBHOOK_LIMITS, WEBHOOK_SIGNATURE_PATTERN } from '@agent-studio/contracts';

/**
 * 签名回调的签名算法（20 REQ-002，PRD §8.6）：
 * HMAC-SHA256(key = 回调密钥的 UTF-8 字节, message = timestamp + "." + eventId + "." + 原始请求字节)，
 * 结果以 `v1=<小写十六进制>` 放在 X-Signature 头。
 */
export function signWebhook(
  secret: string | Buffer,
  timestamp: string | number,
  eventId: string,
  rawBody: Buffer | string,
): string {
  const mac = createHmac('sha256', secret);
  mac.update(`${timestamp}.${eventId}.`);
  mac.update(rawBody);
  return `v1=${mac.digest('hex')}`;
}

/** 任一有效密钥签名一致即通过；固定时间比较，长度不符直接失败。 */
export function verifyWebhookSignature(
  keys: readonly Buffer[],
  timestamp: string,
  eventId: string,
  rawBody: Buffer,
  header: string,
): boolean {
  const m = WEBHOOK_SIGNATURE_PATTERN.exec(header);
  if (!m) return false;
  const given = Buffer.from(m[1]!, 'hex');
  let ok = false;
  // 每把密钥都比较（不提前返回），耗时不随匹配位置变化
  for (const key of keys) {
    const expected = Buffer.from(signWebhook(key, timestamp, eventId, rawBody).slice(3), 'hex');
    if (expected.length === given.length && timingSafeEqual(expected, given)) ok = true;
  }
  return ok;
}

/** X-Timestamp 为 UTC Unix 秒（十进制整数），与平台时间相差不超过 5 分钟。 */
export function webhookTimestampValid(header: string, nowMs = Date.now()): boolean {
  if (!/^\d{1,12}$/.test(header)) return false;
  return Math.abs(nowMs / 1000 - Number(header)) <= WEBHOOK_LIMITS.toleranceSeconds;
}
