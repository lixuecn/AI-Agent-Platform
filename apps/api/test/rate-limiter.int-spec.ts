import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RateLimiter, rateKey } from '../src/common/rate-limiter.js';
import { createTestApp, redisOf, resetState } from './helpers.js';

let app: INestApplication;
let limiter: RateLimiter;
beforeAll(async () => {
  ({ app } = await createTestApp());
  limiter = app.get(RateLimiter);
});
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('RateLimiter（Redis 固定窗口）', () => {
  it('counts hits and sets the TTL only on the first hit of a window', async () => {
    const key = rateKey('test', 'a@example.com');
    expect((await limiter.hit(key, 60)).count).toBe(1);
    await redisOf(app).expire(key, 30);
    const second = await limiter.hit(key, 60);
    expect(second.count).toBe(2);
    expect(second.ttlSeconds).toBeLessThanOrEqual(30);
    expect(await limiter.count(key)).toBe(2);
  });

  it('resets a key', async () => {
    const key = rateKey('test', 'b');
    await limiter.hit(key, 60);
    await limiter.reset(key);
    expect(await limiter.count(key)).toBe(0);
  });

  it('hashes identifiers so emails are not stored in plain text', () => {
    const key = rateKey('login:email', 'secret@example.com');
    expect(key).toMatch(/^rl:login:email:[0-9a-f]{32}$/);
    expect(key).not.toContain('secret');
  });
});
