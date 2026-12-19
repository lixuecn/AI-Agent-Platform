import { describe, expect, it } from 'vitest';
import { assertIsolatedRedis } from '../../../vitest.env.mjs';

describe('assertIsolatedRedis', () => {
  it.each([
    ['redis://localhost:6379', 'redis://localhost:6379/0'],
    ['redis://127.0.0.1:6379/0', 'redis://localhost:6379'],
    ['redis://localhost/2', 'redis://localhost:6379/2'],
  ])('rejects %s vs %s (same database)', (test, app) => {
    expect(() => assertIsolatedRedis(test, app)).toThrow(/同一个 Redis 库/);
  });

  it('accepts a different logical database', () => {
    expect(assertIsolatedRedis('redis://localhost:6379/15', 'redis://localhost:6379')).toBe(
      'redis://localhost:6379/15',
    );
  });

  it('requires a test url', () => {
    expect(() => assertIsolatedRedis(undefined, 'redis://localhost:6379')).toThrow(
      /REDIS_URL_TEST/,
    );
  });
});
