import { describe, expect, it } from 'vitest';
import { BREAKER_LIMITS, outcomeKindOf } from '@agent-studio/contracts';
import { nextCooldownMs, shouldTrip } from '../src';

const F = 'FAILURE' as const;
const S = 'SUCCESS' as const;

describe('21 REQ-001 熔断判定（纯函数）', () => {
  it('连续 5 次计入失败 → 熔断；中间夹一次成功则不计连续', () => {
    expect(shouldTrip({ recent: [F, F, F, F, F], windowTotal: 5, windowFailures: 5 }).trip).toBe(
      true,
    );
    const d = shouldTrip({ recent: [F, F, F, F, S], windowTotal: 5, windowFailures: 4 });
    expect(d.trip).toBe(false);
    expect(d.snapshot.consecutiveFailures).toBe(4);
    // CR21 M-03：评估延迟期间又有一次成功（新→旧：S, F×5），已达到的连续失败仍熔断
    const late = shouldTrip({ recent: [S, F, F, F, F, F], windowTotal: 6, windowFailures: 5 });
    expect(late.trip).toBe(true);
    expect(late.snapshot.consecutiveFailures).toBe(5);
  });

  it('5 分钟错误率 ≥ 50% 且样本 ≥ 10 → 熔断；样本不足不熔断', () => {
    const tripped = shouldTrip({ recent: [S, F, F], windowTotal: 10, windowFailures: 5 });
    expect(tripped.trip).toBe(true);
    expect(tripped.reason).toContain('错误率 50%');
    expect(shouldTrip({ recent: [S, F], windowTotal: 9, windowFailures: 8 }).trip).toBe(false);
    expect(shouldTrip({ recent: [S], windowTotal: 10, windowFailures: 4 }).trip).toBe(false);
  });

  it('冷却翻倍，不超过 30 分钟', () => {
    expect(nextCooldownMs(BREAKER_LIMITS.cooldownMs)).toBe(4 * 60_000);
    expect(nextCooldownMs(16 * 60_000)).toBe(BREAKER_LIMITS.maxCooldownMs);
    expect(nextCooldownMs(BREAKER_LIMITS.maxCooldownMs)).toBe(BREAKER_LIMITS.maxCooldownMs);
  });

  it('计入口径：401/403/404/410、5xx、超时、结果不明计入；输入错误、限流、平台原因不计入', () => {
    for (const code of [
      'AGENT_AUTH_FAILED',
      'AGENT_ENDPOINT_GONE',
      'AGENT_SERVER_ERROR',
      'AGENT_UNAVAILABLE',
      'AGENT_TIMEOUT',
    ])
      expect(outcomeKindOf('FAILED', code)).toBe('FAILURE');
    expect(outcomeKindOf('UNKNOWN', 'AGENT_NETWORK_ERROR')).toBe('FAILURE');
    for (const code of [
      'AGENT_INPUT_REJECTED',
      'INPUT_INVALID',
      'AGENT_RATE_LIMITED',
      'AGENT_CIRCUIT_OPEN',
      'AGENT_NOT_EXECUTABLE',
      'CONSENT_REQUIRED',
    ])
      expect(outcomeKindOf('FAILED', code)).toBe('IGNORED');
    expect(outcomeKindOf('SUCCEEDED')).toBe('SUCCESS');
  });
});
