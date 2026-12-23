import { ErrorCode } from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';

/** 管理端游标：按 (时间, ID) 倒序分页。游标为 base64url JSON，解码后校验时间往返与 UUID。 */
export interface TimeCursor {
  t: string;
  id: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const encodeCursor = (t: Date, id: string) =>
  Buffer.from(JSON.stringify({ t: t.toISOString(), id }), 'utf8').toString('base64url');

export function decodeCursor(raw?: string): TimeCursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as TimeCursor;
    if (
      typeof c?.t === 'string' &&
      typeof c.id === 'string' &&
      UUID.test(c.id) &&
      !Number.isNaN(Date.parse(c.t)) &&
      new Date(c.t).toISOString() === c.t
    )
      return c;
  } catch {
    // 落到下方统一错误
  }
  throw new AppException(ErrorCode.VALIDATION_FAILED, '分页游标无效，请从第一页重新查询');
}

/** (createdAt, id) 倒序的“游标之后”条件 */
export const afterCursor = (c: TimeCursor) => ({
  OR: [{ createdAt: { lt: new Date(c.t) } }, { createdAt: new Date(c.t), id: { lt: c.id } }],
});

/** 多取一条判断是否有下一页 */
export function pageOf<R extends { id: string; createdAt: Date }, T>(
  rows: R[],
  limit: number,
  map: (r: R) => T,
): { items: T[]; nextCursor: string | null } {
  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(map),
    nextCursor: more && last ? encodeCursor(last.createdAt, last.id) : null,
  };
}
