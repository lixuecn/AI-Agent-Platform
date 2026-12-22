import { describe, expect, it } from 'vitest';
import { MATCH_WEIGHTS, normalizeRating } from '@agent-studio/contracts';
import {
  compareRanked,
  reasonsOf,
  type ScoreInput,
  scoreOf,
} from '../src/scheduler/matching/score.js';

const base: ScoreInput = {
  matched: 1,
  required: 1,
  successRate: { value: null, samples: 0 },
  rating: { value: null, samples: 0 },
  totalCredits: 110,
  budgetCredits: 220,
  occupancy: 1,
  limit: 4,
};

describe('12 REQ-003.03 评分', () => {
  it('权重之和为 1', () => {
    const sum = Object.values(MATCH_WEIGHTS).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  it('四个分量与总分：技能 1、质量先验 0.5（样本不足）、价格 0.5、负载 0.75', () => {
    const r = scoreOf(base);
    expect(r.score).toEqual({ skill: 1, quality: 0.5, price: 0.5, load: 0.75, total: 72.5 });
    expect(r.insufficientSamples).toBe(true);
  });

  it('样本足够才用真实质量，否则先验；分量截断在 0–1', () => {
    const trusted = scoreOf({
      ...base,
      successRate: { value: 0.9, samples: 5 },
      rating: { value: 0.7, samples: 5 },
    });
    expect(trusted.score.quality).toBe(0.8);
    expect(trusted.insufficientSamples).toBe(false);
    const few = scoreOf({
      ...base,
      successRate: { value: 1, samples: 4 },
      rating: { value: 1, samples: 9 },
    });
    expect(few.score.quality).toBe(0.75);
    expect(few.insufficientSamples).toBe(true);
    expect(scoreOf({ ...base, occupancy: 9 }).score.load).toBe(0);
    expect(scoreOf({ ...base, totalCredits: 0, budgetCredits: 0 }).score.price).toBe(1);
    expect(scoreOf({ ...base, matched: 1, required: 2 }).score.skill).toBe(0.5);
  });

  it('16：评分门槛 3、成功率门槛 5 各自独立（边界 2/3 与 4/5）；评分按 (avg − 1) / 4 归一化', () => {
    const q = (sr: number, rt: number) =>
      scoreOf({
        ...base,
        successRate: { value: 1, samples: sr },
        rating: { value: 1, samples: rt },
      });
    expect(q(5, 2).score.quality).toBe(0.75); // 评分 2 条不可信 → 中性
    expect(q(5, 3).score.quality).toBe(1); // 评分 3 条可信
    expect(q(4, 3).score.quality).toBe(0.75); // 成功率 4 次不可信
    expect(q(5, 3).insufficientSamples).toBe(false);
    const few = {
      ...base,
      successRate: { value: 1, samples: 5 },
      rating: { value: 1, samples: 2 },
    };
    expect(reasonsOf(few, { insufficientSamples: true, queued: false })).toContain(
      '评分样本不足，评分按中性分计算',
    );
    expect(normalizeRating(1)).toBe(0);
    expect(normalizeRating(3)).toBe(0.5);
    expect(normalizeRating(5)).toBe(1);
  });

  it('相同输入结果相同', () => {
    expect(scoreOf(base)).toEqual(scoreOf({ ...base }));
  });

  it('稳定排序：总分降序 → 从未分配 / 更早分配优先 → agentId 升序', () => {
    const rows = [
      { agentId: 'b', total: 50, lastAssignedAt: null },
      { agentId: 'a', total: 50, lastAssignedAt: new Date(2000) },
      { agentId: 'c', total: 50, lastAssignedAt: new Date(1000) },
      { agentId: 'd', total: 80, lastAssignedAt: new Date(5000) },
      { agentId: 'a2', total: 50, lastAssignedAt: null },
    ];
    expect([...rows].sort(compareRanked).map((r) => r.agentId)).toEqual(['d', 'a2', 'b', 'c', 'a']);
    expect(
      [...rows]
        .reverse()
        .sort(compareRanked)
        .map((r) => r.agentId),
    ).toEqual(['d', 'a2', 'b', 'c', 'a']);
  });

  it('推荐原因含能力覆盖、报价、负载或排队、样本不足', () => {
    expect(reasonsOf(base, { insufficientSamples: true, queued: false })).toEqual([
      '覆盖全部 1 个所需能力',
      '报价 110 积分（含平台费），预算 220 积分',
      '当前负载 1/4',
      '质量样本不足，按中性分计算',
    ]);
    expect(
      reasonsOf({ ...base, occupancy: 4 }, { insufficientSamples: false, queued: true })[2],
    ).toBe('当前满载（4/4），需排队，最长等待 5 分钟');
  });
});

describe('12 CR 输入校验去重与时间预算', () => {
  it('相同 Schema 内容只校验一次；预算用完后返回 null 并标记 exhausted', async () => {
    const { createInputChecker } = await import('../src/scheduler/matching/input-check.js');
    let clock = 0;
    const calls: unknown[] = [];
    const validate = (schema: unknown) => {
      calls.push(schema);
      clock += 400; // 每次校验耗时 400ms
      return (schema as { bad?: boolean }).bad ? ['不兼容'] : [];
    };
    const c = createInputChecker({ prompt: 'x' }, validate, 1000, () => clock);
    expect(c.check({ type: 'object' })).toBe(true);
    expect(c.check({ type: 'object' })).toBe(true); // 命中缓存
    expect(c.check({ bad: true })).toBe(false);
    expect(calls).toHaveLength(2);
    expect(c.exhausted).toBe(false);
    expect(c.check({ type: 'string' })).toBe(true); // 800 < 1000，仍校验
    expect(c.check({ type: 'number' })).toBeNull(); // 1200 ≥ 1000
    expect(c.exhausted).toBe(true);
    // 已校验过的仍可从缓存得到结论
    expect(c.check({ bad: true })).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it('CR2 最后一次校验越过预算即标记耗尽：之后命中缓存也能看到 exhausted', async () => {
    const { createInputChecker } = await import('../src/scheduler/matching/input-check.js');
    let clock = 0;
    const c = createInputChecker(
      {},
      () => {
        clock += 400;
        return [];
      },
      1000,
      () => clock,
    );
    expect(c.check({ a: 1 })).toBe(true);
    expect(c.check({ a: 2 })).toBe(true);
    expect(c.exhausted).toBe(false);
    expect(c.check({ a: 3 })).toBe(true); // 1200 ≥ 1000
    expect(c.exhausted).toBe(true);
    expect(c.check({ a: 1 })).toBe(true);
    expect(c.exhausted).toBe(true);
  });
});
