import { describe, expect, it } from 'vitest';
import {
  eventScanFrom,
  fallbackWaitStart,
  fifoCandidates,
  knownWaitStart,
  scanWaitEvents,
  waitEventSettled,
} from '../src/dashboard/dashboard.service.js';

const ev = (id: string, event: string, jobId: string): [string, string[]] => [
  id,
  ['event', event, 'jobId', jobId],
];

/** 17 CR G2：队列任务实际进入等待的时刻 */
describe('队列等待起点', () => {
  it('从未处理、非延迟入队：创建时间，无需查事件流', () => {
    expect(knownWaitStart({ timestamp: 1000 })).toBe(1000);
    expect(knownWaitStart({ timestamp: 1000, opts: { delay: 0 } })).toBe(1000);
  });

  it('延迟入队或处理过的任务需查事件流；处理过的从 processedOn 前留时钟偏差余量开始', () => {
    expect(knownWaitStart({ timestamp: 1000, opts: { delay: 600_000 } })).toBeNull();
    expect(knownWaitStart({ timestamp: 1000, processedOn: 50_000 })).toBeNull();
    expect(eventScanFrom({ timestamp: 1000, opts: { delay: 600_000 } })).toBe(1000);
    expect(eventScanFrom({ timestamp: 1000, processedOn: 50_000 })).toBe(45_000);
  });

  it('事件流已裁剪的估计：重试取最近一次开始处理；延迟取到期时刻且不晚于现在', () => {
    expect(fallbackWaitStart({ timestamp: 1000, processedOn: 5000 }, 9000)).toBe(5000);
    expect(fallbackWaitStart({ timestamp: 1000, opts: { delay: 3000 } }, 9000)).toBe(4000);
    expect(fallbackWaitStart({ timestamp: 1000, opts: { delay: 60_000 } }, 9000)).toBe(9000);
  });

  it('G2-3：首次入队与开始处理同一毫秒，长时间处理后失败重试 → 取重试时的 waiting', () => {
    const entries = [
      ev('1000-0', 'waiting', '7'),
      ev('1000-1', 'active', '7'),
      ev('1000-2', 'waiting', '8'),
      ev('91000-0', 'waiting', '7'),
      ev('97000-0', 'completed', '8'),
    ];
    const r = scanWaitEvents(entries, '7', null);
    expect(r).toEqual({ candidate: 91_000, lastMs: 97_000 });
    expect(waitEventSettled({ timestamp: 1000, processedOn: 1000 }, r.lastMs)).toBe(true);
  });

  it('候选跨页保留；之后出现 active 作废；处理过的任务未扫过偏差窗口前不确定', () => {
    let r = scanWaitEvents([ev('3000-0', 'waiting', '7')], '7', null);
    expect(r.candidate).toBe(3000);
    expect(waitEventSettled({ timestamp: 0, processedOn: 2000 }, r.lastMs)).toBe(false);
    r = scanWaitEvents([ev('3500-0', 'active', '7'), ev('9000-0', 'stalled', '9')], '7', 3000);
    expect(r.candidate).toBeNull();
    expect(waitEventSettled({ timestamp: 0, opts: { delay: 10 } }, null)).toBe(true);
  });

  it('G2-4：普通等待候选取到第一个从未处理的任务为止（失锁恢复的任务插在消费端）', () => {
    type J = { id: string; processedOn?: number };
    const stalled: J = { id: 's', processedOn: 9000 };
    const retried: J = { id: 'r', processedOn: 8000 };
    const fresh: J = { id: 'f' };
    const later: J = { id: 'l' };
    expect(fifoCandidates([stalled, retried, fresh, later])).toEqual([stalled, retried, fresh]);
    expect(fifoCandidates([fresh, later])).toEqual([fresh]);
    expect(fifoCandidates([undefined, stalled])).toEqual([stalled]);
    expect(fifoCandidates([])).toEqual([]);
  });
});
