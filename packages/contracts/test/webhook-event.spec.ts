import { describe, expect, it } from 'vitest';
import {
  createAgentDraftSchemas,
  webhookEventSchema,
  webhookUrlFor,
} from '../src';

const base = {
  eventId: 'evt_001',
  invocationId: 'inv_001',
  externalTaskId: 'remote_001',
  sequence: 3,
};

describe('20 签名回调事件契约', () => {
  it('PRD §8.6 示例与各状态事件通过；状态与类型不符、未知类型、片段超长被拒绝', () => {
    expect(
      webhookEventSchema.safeParse({
        ...base,
        type: 'invocation.succeeded',
        status: 'SUCCEEDED',
        output: { text: '生成完成', artifacts: [] },
      }).success,
    ).toBe(true);
    expect(
      webhookEventSchema.safeParse({ ...base, type: 'invocation.running', status: 'ACCEPTED' })
        .success,
    ).toBe(true);
    expect(
      webhookEventSchema.safeParse({
        ...base,
        type: 'invocation.failed',
        status: 'FAILED',
        error: { code: 'MODEL_ERROR', message: '失败', retryable: false },
      }).success,
    ).toBe(true);
    expect(
      webhookEventSchema.safeParse({ ...base, type: 'invocation.cancelled', status: 'CANCELLED' })
        .success,
    ).toBe(true);
    expect(
      webhookEventSchema.safeParse({
        ...base,
        type: 'invocation.delta',
        status: 'RUNNING',
        delta: { text: '片段' },
      }).success,
    ).toBe(true);
    for (const bad of [
      { ...base, type: 'invocation.succeeded', status: 'RUNNING' },
      { ...base, type: 'invocation.done', status: 'SUCCEEDED' },
      { ...base, type: 'invocation.delta', status: 'RUNNING', delta: { text: 'x'.repeat(8193) } },
      { ...base, eventId: 'bad id', type: 'invocation.running', status: 'RUNNING' },
      { ...base, sequence: -1, type: 'invocation.running', status: 'RUNNING' },
    ])
      expect(webhookEventSchema.safeParse(bad).success).toBe(false);
  });

  it('回调地址由公开 API 地址与 Agent ID 组成', () => {
    expect(webhookUrlFor('https://p.example.com/api/v1/', 'a1')).toBe(
      'https://p.example.com/api/v1/webhooks/agent/a1',
    );
  });

  it('streamingAllowed 只适用于异步模式', () => {
    const { partial } = createAgentDraftSchemas({ allowInsecureEndpoints: false });
    expect(partial.safeParse({ executionMode: 'async', streamingAllowed: true }).success).toBe(
      true,
    );
    const r = partial.safeParse({ executionMode: 'sync', streamingAllowed: true });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['streamingAllowed']);
  });
});
