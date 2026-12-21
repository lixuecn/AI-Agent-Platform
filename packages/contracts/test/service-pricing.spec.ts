import { describe, expect, it } from 'vitest';
import {
  AGENT_LIMITS,
  assertServicePrice,
  computeQuote,
  DEFAULT_PLATFORM_FEE_RULE,
  platformFeeOf,
  rewardPointsOf,
} from '../src';

const rule = DEFAULT_PLATFORM_FEE_RULE;
const line = (unitCredits: number, quantity = 1) => ({
  agentVersionId: 'v',
  unitCredits,
  quantity,
});

describe('11 REQ-002 报价计算与平台费', () => {
  it('PRD FR-14 示例：100 + 120 + 80，费率 10% → 平台费 30、总额 330', () => {
    const q = computeQuote([line(100), line(120), line(80)], rule);
    expect(q).toMatchObject({ subtotal: 300, platformFee: 30, total: 330, feeRuleVersion: 1 });
    expect(q.lines.map((l) => l.amount)).toEqual([100, 120, 80]);
  });

  it('PRD §4.3 示例：700 → 平台费 70、总额 770；数量参与服务费', () => {
    expect(computeQuote([line(700)], rule)).toMatchObject({ platformFee: 70, total: 770 });
    expect(computeQuote([line(350, 2)], rule)).toMatchObject({ subtotal: 700, total: 770 });
  });

  it('免费服务：小计为 0 时平台费为 0（即使配置了最低收费）', () => {
    expect(computeQuote([line(0), line(0)], rule)).toMatchObject({ platformFee: 0, total: 0 });
    expect(platformFeeOf(0, { rateBps: 1000, minCredits: 5 })).toBe(0);
  });

  it('取整边界：向上取整、整数运算无浮点误差；最低收费生效', () => {
    expect(platformFeeOf(1, rule)).toBe(1); // 0.1 → 1
    expect(platformFeeOf(10, rule)).toBe(1); // 恰好 1
    expect(platformFeeOf(11, rule)).toBe(2); // 1.1 → 2
    expect(platformFeeOf(30, { rateBps: 1000, minCredits: 0 })).toBe(3); // 0.1 × 30 不因浮点误差多计
    expect(platformFeeOf(999, { rateBps: 333, minCredits: 0 })).toBe(34); // 33.2667 → 34
    expect(platformFeeOf(100, { rateBps: 0, minCredits: 0 })).toBe(0);
    expect(platformFeeOf(100, { rateBps: 1000, minCredits: 15 })).toBe(15);
    const big = AGENT_LIMITS.maxPriceCredits * 100;
    expect(platformFeeOf(big, rule)).toBe(big / 10);
  });

  it('数量与单价必须是合法整数', () => {
    expect(() => computeQuote([line(10, 0)], rule)).toThrow(RangeError);
    expect(() => computeQuote([line(10, 101)], rule)).toThrow(RangeError);
    expect(() => computeQuote([line(1.5)], rule)).toThrow(RangeError);
    expect(() => platformFeeOf(-1, rule)).toThrow(RangeError);
  });
});

describe('11 REQ-001 价格校验与 REQ-004 奖励点数', () => {
  it('free 必须为 0；fixed 为 1 到上限的整数（上限 100000，REQ-001）', () => {
    expect(AGENT_LIMITS.maxPriceCredits).toBe(100_000);
    expect(() => assertServicePrice('FIXED', 100_000)).not.toThrow();
    expect(() => assertServicePrice('FIXED', 100_001)).toThrow(RangeError);
    expect(() => assertServicePrice('FREE', 0)).not.toThrow();
    expect(() => assertServicePrice('FREE', 1)).toThrow(RangeError);
    expect(() => assertServicePrice('FIXED', 0)).toThrow(RangeError);
    expect(() => assertServicePrice('FIXED', AGENT_LIMITS.maxPriceCredits)).not.toThrow();
    expect(() => assertServicePrice('FIXED', AGENT_LIMITS.maxPriceCredits + 1)).toThrow(RangeError);
    expect(() => assertServicePrice('FIXED', 2.5)).toThrow(RangeError);
  });

  it('奖励 = 服务费 × 比例，向下取整；默认 100%', () => {
    expect(rewardPointsOf(120)).toBe(120);
    expect(rewardPointsOf(99, 5000)).toBe(49);
    expect(rewardPointsOf(0)).toBe(0);
    expect(() => rewardPointsOf(-1)).toThrow(RangeError);
  });
});
