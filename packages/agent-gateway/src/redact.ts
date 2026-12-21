import { redactObject } from '@agent-studio/contracts';

const MAX_MESSAGE = 300;

/**
 * 外部文本脱敏（09 REQ-003）：去掉已知凭据、Bearer 值、常见密钥格式与长随机串，再截断。
 * 服务方返回的错误消息、测试摘要都要经过这里才能展示或保存。
 */
export function redactText(
  text: string,
  secrets: readonly string[] = [],
  max = MAX_MESSAGE,
): string {
  let s = text;
  for (const secret of secrets) if (secret) s = s.split(secret).join('[REDACTED]');
  s = s
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED]')
    // 32 位以上连续的十六进制或 base64 字符：多半是密钥或令牌
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, '[REDACTED]');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 结构化数据脱敏：敏感键名替换，字符串值与键名都做文本脱敏（服务方可能把收到的凭据回显为属性名），
 * 序列化后再按已知凭据整体检查一次，并限制体积。
 */
export function redactValue(
  value: unknown,
  secrets: readonly string[] = [],
  maxChars = 2000,
): unknown {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactText(v, secrets, 500);
    if (Array.isArray(v)) return v.slice(0, 20).map(walk);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .slice(0, 50)
          .map(([k, x]) => [redactText(k, secrets, 100), walk(x)]),
      );
    return v;
  };
  let out = walk(redactObject(value));
  let json = JSON.stringify(out) ?? 'null';
  if (secrets.some((secret) => secret && json.includes(secret))) {
    json = redactText(json, secrets, Number.MAX_SAFE_INTEGER);
    out = { redacted: true, preview: json.slice(0, maxChars) };
  }
  return json.length > maxChars ? { truncated: true, preview: json.slice(0, maxChars) } : out;
}
