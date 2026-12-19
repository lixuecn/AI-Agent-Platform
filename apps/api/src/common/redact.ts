/** 脱敏规则（02 DES-006，从 01 logger 抽出）：日志与审计 metadata 共用。 */
export const SENSITIVE_KEYS = [
  'password',
  'passwordHash',
  'currentPassword',
  'newPassword',
  'apiKey',
  'token',
  'tokenHash',
  'secret',
  'authorization',
  'cookie',
];

const SENSITIVE_PATTERN = /pass(word)?|token|secret|api[-_]?key|authorization|cookie/i;
export const REDACTED = '[REDACTED]';

/** 深拷贝并替换敏感字段（键名不区分大小写匹配），用于写入审计日志的 metadata。 */
export function redactObject(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactObject(v, depth + 1));
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SENSITIVE_PATTERN.test(k) ? REDACTED : redactObject(v, depth + 1),
      ]),
    );
  }
  return value;
}
