/**
 * 游标键校验（12 市场与 16 公开评价共用）：游标由服务端签发，解码后逐项校验，非法值一律按游标无效处理。
 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 服务端生成的时间键：UTC ISO 毫秒格式，年份 0001–9999（PostgreSQL 不接受 0 年，扩展年份格式也不接受），
 * 且解析后能原样还原（排除 2 月 30 日等非法日期）。
 */
const ISO_UTC = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const isServerTime = (k: unknown): k is string =>
  typeof k === 'string' &&
  ISO_UTC.test(k) &&
  !Number.isNaN(Date.parse(k)) &&
  new Date(k).toISOString() === k;
