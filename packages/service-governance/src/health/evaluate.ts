import { type AgentHealthStatus, HEALTH_POLICY } from '@agent-studio/contracts';

export interface CallStats {
  total: number;
  errors: number;
}

export interface HealthEvaluation {
  status: AgentHealthStatus;
  reason: string | null;
}

/**
 * 健康判定（10 REQ-001，PRD FR-10），纯函数。`checks` 为当前版本的探测结果，最新在前。
 * - 连续 3 次失败 → OFFLINE；
 * - 最近 10 次失败 ≥ 3，或真实调用错误率超阈值 → DEGRADED；
 * - 连续 2 次成功且无错误峰值 → HEALTHY；
 * - 其余保持原状态（单次失败不会让 HEALTHY 变化；UNKNOWN 等到连续成功）。
 * OFFLINE 的恢复门槛独立：最近连续成功不足 2 次时保持 OFFLINE（间歇失败或调用错误率不能让它提前回到可执行），
 * 达到门槛后再按探测窗口与调用错误率判定 HEALTHY 或 DEGRADED。
 * 判定 DEGRADED 的窗口只统计最近一次“连续 3 次失败”之后的探测：离线恢复后连续 2 次成功即为 HEALTHY，
 * 不会因为导致离线的那几次失败仍在最近 10 次里而卡在 DEGRADED；没有连续失败的反复抖动仍判 DEGRADED。
 */
export function evaluateHealth(
  checks: readonly boolean[],
  calls: CallStats,
  current: AgentHealthStatus,
): HealthEvaluation {
  const p = HEALTH_POLICY;
  const run = p.offlineAfterFailures;
  if (checks.length >= run && checks.slice(0, run).every((ok) => !ok))
    return { status: 'OFFLINE', reason: `连续 ${run} 次健康探测失败` };

  const healthy = p.healthyAfterSuccesses;
  const recovered = checks.length >= healthy && checks.slice(0, healthy).every((ok) => ok);
  if (current === 'OFFLINE' && !recovered) return { status: 'OFFLINE', reason: null };

  let windowEnd = checks.length;
  for (let i = 0; i + run <= checks.length; i += 1)
    if (checks.slice(i, i + run).every((ok) => !ok)) {
      windowEnd = i;
      break;
    }
  const window = checks.slice(0, Math.min(windowEnd, p.degradedWindow));
  const failures = window.filter((ok) => !ok).length;
  if (failures >= p.degradedFailures)
    return {
      status: 'DEGRADED',
      reason: `最近 ${window.length} 次健康探测失败 ${failures} 次`,
    };

  const spike = calls.total >= p.callMinSamples && calls.errors / calls.total > p.callErrorRate;
  if (spike)
    return {
      status: 'DEGRADED',
      reason: `最近 ${calls.total} 次真实调用错误率 ${Math.round((calls.errors / calls.total) * 100)}%`,
    };

  if (recovered) return { status: 'HEALTHY', reason: null };

  return { status: current, reason: null };
}
