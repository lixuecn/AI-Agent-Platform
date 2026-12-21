import { CreditsError } from '../errors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * UUID 的规范形式（小写）。数据库 UUID 列按值比较，大小写不同的同一 UUID 是同一个值；
 * 用它生成业务键或去重前必须先规范化，否则会绕过幂等。
 */
export function canonicalUuid(value: string, what = 'ID'): string {
  if (typeof value !== 'string' || !UUID_RE.test(value))
    throw new CreditsError('INVALID_AMOUNT', `${what}必须是 UUID`);
  return value.toLowerCase();
}

/** 可空 UUID 的规范形式。 */
export function canonicalUuidOrNull(
  value: string | null | undefined,
  what?: string,
): string | null {
  return value === null || value === undefined ? null : canonicalUuid(value, what);
}
