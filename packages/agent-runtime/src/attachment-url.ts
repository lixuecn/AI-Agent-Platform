import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/**
 * 附件短期读取地址（13 REQ-003，PRD §8.3）：单对象、带过期时间的 HMAC 签名，不携带平台用户凭据。
 * 签名密钥由凭据主密钥（CREDENTIALS_MASTER_KEY）派生：API（校验）与 Worker（签发）共用，无需新增密钥。
 */
export function attachmentUrlKey(masterKeyBase64: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(masterKeyBase64, 'base64'), '', 'attachment-read-url:v1', 32),
  );
}

const payloadOf = (attachmentId: string, expiresAtSec: number) =>
  `${attachmentId.toLowerCase()}.${expiresAtSec}`;

export function signAttachment(key: Buffer, attachmentId: string, expiresAtSec: number): string {
  return createHmac('sha256', key)
    .update(payloadOf(attachmentId, expiresAtSec))
    .digest('base64url');
}

/** 生成读取地址：`<apiBase>/attachments/<id>/content?exp=<秒>&sig=<签名>`。 */
export function signedAttachmentUrl(
  key: Buffer,
  apiBaseUrl: string,
  attachmentId: string,
  ttlMs: number,
  now = Date.now(),
): { url: string; expiresAt: Date } {
  const exp = Math.floor((now + ttlMs) / 1000);
  const sig = signAttachment(key, attachmentId, exp);
  const base = apiBaseUrl.replace(/\/+$/, '');
  return {
    url: `${base}/attachments/${attachmentId}/content?exp=${exp}&sig=${sig}`,
    expiresAt: new Date(exp * 1000),
  };
}

/** 校验签名与有效期（过期、篡改一律 false）；`maxTtlMs` 限制签发方给出的最长有效期。 */
export function verifyAttachmentSignature(
  key: Buffer,
  attachmentId: string,
  exp: unknown,
  sig: unknown,
  maxTtlMs: number,
  now = Date.now(),
): boolean {
  if (typeof exp !== 'string' || !/^\d{1,12}$/.test(exp) || typeof sig !== 'string') return false;
  const expSec = Number(exp);
  if (expSec * 1000 <= now || expSec * 1000 > now + maxTtlMs + 1000) return false;
  const expected = Buffer.from(signAttachment(key, attachmentId, expSec));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ───────────── 15：上游产物的短期读取地址（发给工作流下游节点） ─────────────

/** 产物读取地址的签名密钥：与附件分开派生，两类地址的签名不能互换。 */
export function artifactUrlKey(masterKeyBase64: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(masterKeyBase64, 'base64'), '', 'artifact-read-url:v1', 32),
  );
}

/** 生成读取地址：`<apiBase>/artifacts/<id>/agent-content?exp=<秒>&sig=<签名>`。 */
export function signedArtifactUrl(
  key: Buffer,
  apiBaseUrl: string,
  artifactId: string,
  ttlMs: number,
  now = Date.now(),
): { url: string; expiresAt: Date } {
  const exp = Math.floor((now + ttlMs) / 1000);
  const sig = signAttachment(key, artifactId, exp);
  const base = apiBaseUrl.replace(/\/+$/, '');
  return {
    url: `${base}/artifacts/${artifactId}/agent-content?exp=${exp}&sig=${sig}`,
    expiresAt: new Date(exp * 1000),
  };
}
