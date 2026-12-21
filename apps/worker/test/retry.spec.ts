import { describe, expect, it, vi } from 'vitest';
import { retryWithBackoff, StartupTimeoutError } from '../src/bootstrap/retry';

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

describe('retryWithBackoff', () => {
  it('retries until success with exponential delays', async () => {
    const clock = fakeClock();
    const delays: number[] = [];
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error('a'))
      .mockRejectedValueOnce(new Error('b'))
      .mockResolvedValue('ok');
    await expect(
      retryWithBackoff(fn, {
        totalTimeoutMs: 30_000,
        ...clock,
        onRetry: (_a, _e, d) => delays.push(d),
      }),
    ).resolves.toBe('ok');
    expect(delays).toEqual([500, 1000]);
  });

  it('bounds an attempt that never settles by the remaining budget', async () => {
    const started = Date.now();
    const hanging = () => new Promise<never>(() => {});
    await expect(retryWithBackoff(hanging, { totalTimeoutMs: 100 })).rejects.toBeInstanceOf(
      StartupTimeoutError,
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('gives up after the total timeout', async () => {
    const clock = fakeClock();
    const fn = vi.fn().mockRejectedValue(new Error('down'));
    await expect(retryWithBackoff(fn, { totalTimeoutMs: 30_000, ...clock })).rejects.toThrow(
      'down',
    );
    expect(clock.now()).toBeGreaterThanOrEqual(30_000);
    expect(clock.now()).toBeLessThan(31_000);
  });
});
