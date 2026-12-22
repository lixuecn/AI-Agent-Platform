import dayjs, { type Dayjs } from 'dayjs';
import { useSearchParams } from 'react-router-dom';

/**
 * 日期范围（17 REQ-004）：网址里用本地日期 `from=YYYY-MM-DD&to=YYYY-MM-DD`，请求时换算为当天起止的 ISO 时间。
 * 工作台与各明细页共用这一换算，同样的日期得到同样的统计范围，卡片数字与列表条数才能一致。
 */
export type DayRange = [Dayjs, Dayjs];
export type RangeValue = [Dayjs | null, Dayjs | null] | null;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const fmtDay = (d: Dayjs) => d.format('YYYY-MM-DD');

export function parseDayRange(params: URLSearchParams): DayRange | null {
  const from = params.get('from');
  const to = params.get('to');
  if (!from || !to || !DAY.test(from) || !DAY.test(to)) return null;
  const a = dayjs(from);
  const b = dayjs(to);
  if (!a.isValid() || !b.isValid() || fmtDay(a) !== from || fmtDay(b) !== to || a.isAfter(b))
    return null;
  return [a, b];
}

/** 当天起止的 ISO 时间（含两端） */
export function isoRange(range: RangeValue | DayRange): { from?: string; to?: string } {
  return {
    from: range?.[0]?.startOf('day').toISOString(),
    to: range?.[1]?.endOf('day').toISOString(),
  };
}

/** 近 N 天（含今天） */
export const lastDays = (n: number): DayRange => [
  dayjs()
    .subtract(n - 1, 'day')
    .startOf('day'),
  dayjs().startOf('day'),
];

/** 网址参数：写入或清除日期范围，保留其他参数 */
export function withDayRange(prev: URLSearchParams, range: RangeValue): URLSearchParams {
  const next = new URLSearchParams(prev);
  if (range?.[0] && range[1]) {
    next.set('from', fmtDay(range[0]));
    next.set('to', fmtDay(range[1]));
  } else {
    next.delete('from');
    next.delete('to');
  }
  return next;
}

/** 明细页：日期范围与网址同步（来自工作台卡片的跳转带上 from/to） */
export function useUrlDayRange(): [DayRange | null, (r: RangeValue) => void] {
  const [params, setParams] = useSearchParams();
  const range = parseDayRange(params);
  return [range, (r) => setParams((prev) => withDayRange(prev, r), { replace: true })];
}

/** 跳转链接的查询串 */
export function linkQuery(range: DayRange | null, extra: Record<string, string> = {}): string {
  const p = new URLSearchParams(extra);
  if (range) {
    p.set('from', fmtDay(range[0]));
    p.set('to', fmtDay(range[1]));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}
