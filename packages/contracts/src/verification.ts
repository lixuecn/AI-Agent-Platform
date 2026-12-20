import { z } from 'zod';

/** 08 域名归属验证与服务凭据：共享常量、DTO 与视图。 */

/** DNS 方式：在 `_agent-marketplace-challenge.<host>` 上配置 TXT 记录。 */
export const VERIFICATION_DNS_LABEL = '_agent-marketplace-challenge';
/** HTTP 方式：`https://<host>` 下的挑战文件路径。 */
export const VERIFICATION_HTTP_PATH = '/.well-known/agent-marketplace-challenge.txt';
/** 挑战值前缀，后接 32 字节随机数的 base64url 编码。 */
export const VERIFICATION_VALUE_PREFIX = 'agent-marketplace-verification=';
export const VERIFICATION_CHALLENGE_TTL_HOURS = 72;
export const VERIFICATION_VALID_DAYS = 180;

export const VERIFICATION_METHODS = ['dns', 'http'] as const;
export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];
export const VERIFICATION_METHOD_LABELS: Record<VerificationMethod, string> = {
  dns: 'DNS TXT 记录',
  http: '挑战文件',
};

/**
 * 规范化主机名（归属验证、凭据绑定、发布复核共用）：取 URL 解析后的 ASCII 小写主机名
 * （IDN 已转 punycode），去掉 IPv6 方括号与一个 DNS 根尾点；空标签等异常返回 null。
 */
export function normalizeHostname(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^\[|\]$/g, '');
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || host.split('.').some((label) => label === '')) return null;
  return host;
}

export function verificationRecordName(host: string): string {
  return `${VERIFICATION_DNS_LABEL}.${host}`;
}
export function verificationFileUrl(host: string): string {
  return `https://${host}${VERIFICATION_HTTP_PATH}`;
}

/** `POST /developer/agents/:id/verify`：生成挑战 `{method}`，或检查 `{action:"check"}`。 */
export const verifyRequestSchema = z.union([
  z.object({ method: z.enum(VERIFICATION_METHODS, '请选择验证方式') }).strict(),
  z.object({ action: z.literal('check') }).strict(),
]);
export type VerifyRequest = z.infer<typeof verifyRequestSchema>;

export interface VerificationChallengeView {
  method: VerificationMethod;
  /** DNS 方式的记录名 */
  recordName: string | null;
  /** HTTP 方式的文件地址 */
  fileUrl: string | null;
  value: string;
  expiresAt: string;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface OwnershipView {
  /** 草稿执行地址的主机名；未填写地址时为空。 */
  host: string | null;
  /** NONE：未验证；VERIFIED：180 天内验证过（可复用）；EXPIRED：验证已超过有效期。 */
  status: 'NONE' | 'VERIFIED' | 'EXPIRED';
  method: VerificationMethod | null;
  verifiedAt: string | null;
  validUntil: string | null;
  /** 尚未通过且未过期的最新挑战。 */
  challenge: VerificationChallengeView | null;
}

// ───────────── 服务凭据 ─────────────

export const CREDENTIAL_SECRET_MIN_LENGTH = 16;
export const CREDENTIAL_SECRET_MAX_LENGTH = 4096;

/** `POST /developer/agents/:id/credentials`。凭据会放进 Authorization 请求头，只允许可见 ASCII 字符。 */
export const putCredentialSchema = z
  .object({
    authType: z.literal('bearer', 'P0 只支持 bearer 认证'),
    secret: z
      .string()
      .min(CREDENTIAL_SECRET_MIN_LENGTH, `凭据至少 ${CREDENTIAL_SECRET_MIN_LENGTH} 个字符`)
      .max(CREDENTIAL_SECRET_MAX_LENGTH, `凭据最多 ${CREDENTIAL_SECRET_MAX_LENGTH} 个字符`)
      .regex(/^[\x21-\x7e]+$/, '凭据只能包含可见 ASCII 字符，不能有空格'),
    /** 读取凭据视图时的修订号（未配置过为 0）；与服务端不一致返回 409，防止旧请求覆盖撤销或替换 */
    expectedRevision: z.number().int().min(0),
    /** 页面显示的目标主机（规范化后）；与服务端草稿当前主机不一致返回 409，防止旧页面把凭据绑到别的主机 */
    expectedHost: z.string().min(1).max(253),
  })
  .strict();
export type PutCredentialInput = z.infer<typeof putCredentialSchema>;

/** 撤销需携带确认时看到的修订号：晚到的撤销不能销毁之后写入的新凭据。 */
export const revokeCredentialQuerySchema = z
  .object({ expectedRevision: z.coerce.number().int().min(0) })
  .strict();
export type RevokeCredentialQuery = z.infer<typeof revokeCredentialQuerySchema>;

export interface CredentialView {
  credentialRef: string;
  /** 本视图对应的主机（服务端草稿当前执行地址的主机）；页面只在与自己显示的主机一致时展示与操作 */
  host: string | null;
  authType: 'bearer';
  status: 'ACTIVE' | 'REVOKED';
  /** 修订号：写入时作为 expectedRevision 回传 */
  revision: number;
  /** 当前执行地址主机上凭据的末尾 4 位；未配置为 null */
  maskedTail: string | null;
  /** 当前执行地址主机上是否已配置凭据（凭据按主机绑定，换主机需重新填写） */
  hostConfigured: boolean;
  updatedAt: string;
}
