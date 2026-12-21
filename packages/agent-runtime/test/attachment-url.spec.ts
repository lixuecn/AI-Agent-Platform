import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { attachmentUrlKey, signedAttachmentUrl, verifyAttachmentSignature } from '../src';

const key = attachmentUrlKey(randomBytes(32).toString('base64'));
const TTL = 15 * 60_000;

describe('13 REQ-003 附件签名读取地址', () => {
  it('有效期内校验通过；过期、篡改、换对象、换密钥都失败', () => {
    const id = randomUUID();
    const now = Date.now();
    const { url } = signedAttachmentUrl(key, 'http://api.local/api/v1/', id, TTL, now);
    const u = new URL(url);
    expect(u.pathname).toBe(`/api/v1/attachments/${id}/content`);
    const exp = u.searchParams.get('exp');
    const sig = u.searchParams.get('sig');
    expect(verifyAttachmentSignature(key, id, exp, sig, TTL, now)).toBe(true);
    expect(verifyAttachmentSignature(key, id.toUpperCase(), exp, sig, TTL, now)).toBe(true);
    expect(verifyAttachmentSignature(key, id, exp, sig, TTL, now + TTL + 1000)).toBe(false);
    expect(verifyAttachmentSignature(key, randomUUID(), exp, sig, TTL, now)).toBe(false);
    expect(verifyAttachmentSignature(key, id, String(Number(exp) + 60), sig, TTL, now)).toBe(false);
    const other = attachmentUrlKey(randomBytes(32).toString('base64'));
    expect(verifyAttachmentSignature(other, id, exp, sig, TTL, now)).toBe(false);
    expect(verifyAttachmentSignature(key, id, undefined, sig, TTL, now)).toBe(false);
  });

  it('签发方给出的有效期超过上限时拒绝', () => {
    const id = randomUUID();
    const now = Date.now();
    const { url } = signedAttachmentUrl(key, 'http://a', id, 24 * 60 * 60_000, now);
    const u = new URL(url);
    expect(
      verifyAttachmentSignature(
        key,
        id,
        u.searchParams.get('exp'),
        u.searchParams.get('sig'),
        TTL,
        now,
      ),
    ).toBe(false);
  });
});
