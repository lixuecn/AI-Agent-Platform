import { describe, expect, it } from 'vitest';
import { calcCredits, PriceNotConfiguredError, priceTableSchema } from '../src/pricing';

const table = priceTableSchema.parse({
  models: {
    'openai/gpt': { inputPer1k: 1, outputPer1k: 4 },
    'cheap/m': { inputPer1k: 0.1, outputPer1k: 0.1 },
  },
  images: { 'openai/img': 40 },
  tools: { web_search: 2.5 },
});

describe('03 REQ-004.02 积分计算', () => {
  it('LLM 按每 1000 Token 计价并向上取整', () => {
    expect(
      calcCredits(table, {
        kind: 'LLM',
        provider: 'openai',
        model: 'gpt',
        inputTokens: 1000,
        outputTokens: 1000,
      }),
    ).toBe(5);
    expect(
      calcCredits(table, {
        kind: 'LLM',
        provider: 'openai',
        model: 'gpt',
        inputTokens: 1,
        outputTokens: 0,
      }),
    ).toBe(1);
    expect(
      calcCredits(table, {
        kind: 'LLM',
        provider: 'openai',
        model: 'gpt',
        inputTokens: 0,
        outputTokens: 0,
      }),
    ).toBe(0);
    expect(
      calcCredits(table, {
        kind: 'LLM',
        provider: 'openai',
        model: 'gpt',
        inputTokens: 1500,
        outputTokens: 2001,
      }),
    ).toBe(10); // 1.5 + 8.004
  });

  it('浮点误差不会多计 1 积分', () => {
    // 0.1 × 30000 / 1000 = 3（浮点为 3.0000000000000004）
    expect(
      calcCredits(table, {
        kind: 'LLM',
        provider: 'cheap',
        model: 'm',
        inputTokens: 30000,
        outputTokens: 0,
      }),
    ).toBe(3);
  });

  it('图片与工具按次计价，缺省 1 次', () => {
    expect(calcCredits(table, { kind: 'IMAGE', provider: 'openai', model: 'img' })).toBe(40);
    expect(calcCredits(table, { kind: 'IMAGE', provider: 'openai', model: 'img', units: 3 })).toBe(
      120,
    );
    expect(calcCredits(table, { kind: 'TOOL', provider: 'builtin', model: 'web_search' })).toBe(3);
    expect(
      calcCredits(table, { kind: 'TOOL', provider: 'builtin', model: 'web_search', units: 2 }),
    ).toBe(5);
  });

  it('未配置单价抛 PriceNotConfiguredError', () => {
    expect(() => calcCredits(table, { kind: 'LLM', provider: 'x', model: 'y' })).toThrow(
      PriceNotConfiguredError,
    );
    expect(() => calcCredits(table, { kind: 'TOOL', provider: 'builtin', model: 'nope' })).toThrow(
      PriceNotConfiguredError,
    );
  });

  it('非法用量被拒绝', () => {
    expect(() =>
      calcCredits(table, { kind: 'LLM', provider: 'openai', model: 'gpt', inputTokens: -1 }),
    ).toThrow(RangeError);
    expect(() =>
      calcCredits(table, { kind: 'TOOL', provider: 'b', model: 'web_search', units: 1.5 }),
    ).toThrow(RangeError);
  });

  it('价格表拒绝负数单价', () => {
    expect(() => priceTableSchema.parse({ tools: { a: -1 } })).toThrow();
  });
});
