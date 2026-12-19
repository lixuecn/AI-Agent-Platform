import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { RedisService } from '../infra/redis.service.js';

export interface RateLimitResult {
  count: number;
  ttlSeconds: number;
}

/** 键中的邮箱等标识先哈希，避免在 Redis 中明文保存个人信息。 */
export function rateKey(scope: string, identifier: string): string {
  return `rl:${scope}:${createHash('sha256').update(identifier).digest('hex').slice(0, 32)}`;
}

/** Redis 固定窗口计数器（02 DES-003）。 */
@Injectable()
export class RateLimiter {
  constructor(private readonly redis: RedisService) {}

  /** 计数加一；窗口内第一次计数时设置过期时间。 */
  async hit(key: string, windowSeconds: number): Promise<RateLimitResult> {
    const results = await this.redis.client
      .multi()
      .incr(key)
      .expire(key, windowSeconds, 'NX')
      .ttl(key)
      .exec();
    const count = Number(results?.[0]?.[1] ?? 0);
    const ttl = Number(results?.[2]?.[1] ?? windowSeconds);
    return { count, ttlSeconds: ttl > 0 ? ttl : windowSeconds };
  }

  async count(key: string): Promise<number> {
    return Number((await this.redis.client.get(key)) ?? 0);
  }

  /** 退还一次计数（预占的尝试最终成功时使用），不会低于 0。 */
  async refund(key: string): Promise<void> {
    const n = await this.redis.client.decr(key);
    if (n < 0) await this.redis.client.set(key, '0', 'KEEPTTL');
  }

  async reset(key: string): Promise<void> {
    await this.redis.client.del(key);
  }
}
