import { createHash } from 'node:crypto';

/** 稳定序列化：对象键按字典序，数组保持顺序（摘要与幂等请求比对用）。 */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** 报价输入摘要（REQ-001.02）：标题、描述、输入、附件、期限。 */
export function inputDigestOf(q: {
  title: string;
  description: string;
  input: unknown;
  attachmentIds: string[];
  deadline: Date | null;
}): string {
  return sha256(
    stableStringify({
      title: q.title,
      description: q.description,
      input: q.input,
      attachmentIds: [...q.attachmentIds].map((a) => a.toLowerCase()).sort(),
      deadline: q.deadline?.toISOString() ?? null,
    }),
  );
}
