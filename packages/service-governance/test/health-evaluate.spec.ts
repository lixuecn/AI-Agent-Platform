import { describe, expect, it } from 'vitest';
import { evaluateHealth } from '../src';

const none = { total: 0, errors: 0 };
// 最新在前
const seq = (s: string) => [...s].reverse().map((c) => c === '1');

describe('10 REQ-001 健康判定（纯函数）', () => {
  it('新发布无探测为 UNKNOWN；连续 2 次成功 → HEALTHY；只有 1 次成功仍 UNKNOWN', () => {
    expect(evaluateHealth([], none, 'UNKNOWN').status).toBe('UNKNOWN');
    expect(evaluateHealth(seq('1'), none, 'UNKNOWN').status).toBe('UNKNOWN');
    expect(evaluateHealth(seq('11'), none, 'UNKNOWN').status).toBe('HEALTHY');
  });

  it('单次失败不改变 HEALTHY（AT-19）；连续 3 次失败 → OFFLINE', () => {
    expect(evaluateHealth(seq('1110'), none, 'HEALTHY').status).toBe('HEALTHY');
    expect(evaluateHealth(seq('11100'), none, 'HEALTHY').status).toBe('HEALTHY');
    expect(evaluateHealth(seq('111000'), none, 'HEALTHY')).toEqual({
      status: 'OFFLINE',
      reason: '连续 3 次健康探测失败',
    });
  });

  it('离线后连续 2 次成功恢复 HEALTHY；只恢复 1 次仍 OFFLINE', () => {
    expect(evaluateHealth(seq('110001'), none, 'OFFLINE').status).toBe('OFFLINE');
    expect(evaluateHealth(seq('1100011'), none, 'OFFLINE').status).toBe('HEALTHY');
  });

  it('CR：离线后间歇成功或调用错误率都不能提前离开 OFFLINE；连续 2 次成功后再按错误率判定', () => {
    expect(evaluateHealth(seq('0001'), { total: 5, errors: 2 }, 'OFFLINE').status).toBe('OFFLINE');
    expect(evaluateHealth(seq('000101010'), none, 'OFFLINE').status).toBe('OFFLINE');
    expect(evaluateHealth(seq('00011'), { total: 5, errors: 2 }, 'OFFLINE').status).toBe(
      'DEGRADED',
    );
    expect(evaluateHealth(seq('00011'), none, 'OFFLINE').status).toBe('HEALTHY');
  });

  it('最近 10 次中失败 ≥ 3（不连续）→ DEGRADED；更早的失败滑出窗口后恢复', () => {
    expect(evaluateHealth(seq('1011010111'), none, 'HEALTHY').status).toBe('DEGRADED');
    expect(evaluateHealth(seq('0101011111111111'), none, 'DEGRADED').status).toBe('HEALTHY');
  });

  it('真实调用错误率超过 30%（样本 ≥ 5）→ DEGRADED，即使探测全部成功；样本不足不判定', () => {
    expect(evaluateHealth(seq('111'), { total: 10, errors: 4 }, 'HEALTHY').status).toBe('DEGRADED');
    expect(evaluateHealth(seq('111'), { total: 10, errors: 3 }, 'HEALTHY').status).toBe('HEALTHY');
    expect(evaluateHealth(seq('111'), { total: 4, errors: 4 }, 'HEALTHY').status).toBe('HEALTHY');
  });
});
