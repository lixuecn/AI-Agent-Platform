import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (s) => createHash('sha256').update(s, 'utf8').digest();

/**
 * 校验 `Authorization: Bearer <token>`。比较哈希后的定长摘要，避免长度与内容的时间侧信道（REQ-002）。
 * @param {string | undefined} header
 * @param {string} expected
 */
export function checkBearer(header, expected) {
  if (typeof header !== 'string') return false;
  const m = /^Bearer ([\x21-\x7e]+)$/.exec(header.trim());
  if (!m) return false;
  return timingSafeEqual(digest(m[1]), digest(expected));
}
