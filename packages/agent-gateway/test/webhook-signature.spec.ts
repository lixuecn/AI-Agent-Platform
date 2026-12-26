import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhookSignature, webhookTimestampValid } from '../src';

const SECRET = 'whsec_unit_test_secret_000000000000';
const body = Buffer.from('{"eventId":"evt_1","n":1}');

describe('20 签名回调：签名与验证', () => {
  it('签名原文为 timestamp.eventId.原始字节，HMAC-SHA256 小写十六进制', () => {
    const expected = createHmac('sha256', SECRET)
      .update(`1797703200.evt_1.${body.toString()}`)
      .digest('hex');
    expect(signWebhook(SECRET, 1797703200, 'evt_1', body)).toBe(`v1=${expected}`);
  });

  it('任一有效密钥匹配即通过；篡改请求体、事件 ID、时间戳或格式错误都失败', () => {
    const keys = [Buffer.from('whsec_new_key_0000000000000000'), Buffer.from(SECRET)];
    const sig = signWebhook(SECRET, '100', 'evt_1', body);
    expect(verifyWebhookSignature(keys, '100', 'evt_1', body, sig)).toBe(true);
    expect(verifyWebhookSignature(keys, '101', 'evt_1', body, sig)).toBe(false);
    expect(verifyWebhookSignature(keys, '100', 'evt_2', body, sig)).toBe(false);
    expect(verifyWebhookSignature(keys, '100', 'evt_1', Buffer.from('{}'), sig)).toBe(false);
    expect(verifyWebhookSignature(keys, '100', 'evt_1', body, sig.toUpperCase())).toBe(false);
    expect(verifyWebhookSignature(keys, '100', 'evt_1', body, sig.slice(0, -2))).toBe(false);
    expect(verifyWebhookSignature([], '100', 'evt_1', body, sig)).toBe(false);
  });

  it('时间窗 ±300 秒，只接受十进制整数秒', () => {
    const now = 1_800_000_000_000;
    expect(webhookTimestampValid(String(now / 1000 - 300), now)).toBe(true);
    expect(webhookTimestampValid(String(now / 1000 + 300), now)).toBe(true);
    expect(webhookTimestampValid(String(now / 1000 - 301), now)).toBe(false);
    expect(webhookTimestampValid(String(now / 1000 + 301), now)).toBe(false);
    expect(webhookTimestampValid('1.5e9', now)).toBe(false);
    expect(webhookTimestampValid(String(now), now)).toBe(false);
  });
});
