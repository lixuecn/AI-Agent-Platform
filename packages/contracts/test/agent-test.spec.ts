import { describe, expect, it } from 'vitest';
import { DEFAULT_INPUT_SCHEMA, runAgentTestSchema, sampleInputFor } from '../src';

describe('09 REQ-004 接口测试契约', () => {
  it('样例输入预填：examples 优先，其次 default，否则按必填字段类型生成', () => {
    expect(sampleInputFor(DEFAULT_INPUT_SCHEMA)).toEqual({ prompt: '接口测试样例' });
    expect(sampleInputFor({ examples: [{ prompt: 'a' }], default: { prompt: 'b' } })).toEqual({
      prompt: 'a',
    });
    expect(sampleInputFor({ default: { q: 1 } })).toEqual({ q: 1 });
    expect(
      sampleInputFor({
        required: ['n', 'tags', 'style'],
        properties: {
          n: { type: 'integer' },
          tags: { type: 'array' },
          style: { examples: ['cartoon'] },
        },
      }),
    ).toEqual({ n: 1, tags: [], style: 'cartoon' });
    expect(sampleInputFor(undefined)).toEqual({});
  });

  it('请求参数：模式必选、输入必须是对象且不超过 16 KB、拒绝未知字段', () => {
    expect(runAgentTestSchema.safeParse({ mode: 'contract', input: { prompt: 'x' } }).success).toBe(
      true,
    );
    expect(runAgentTestSchema.safeParse({ mode: 'live', input: {} }).success).toBe(false);
    expect(runAgentTestSchema.safeParse({ mode: 'sample', input: [] }).success).toBe(false);
    expect(
      runAgentTestSchema.safeParse({ mode: 'sample', input: { p: 'x'.repeat(17000) } }).success,
    ).toBe(false);
    expect(runAgentTestSchema.safeParse({ mode: 'sample', input: {}, token: 'x' }).success).toBe(
      false,
    );
  });
});
