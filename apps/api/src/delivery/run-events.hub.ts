import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { runChannel } from '@agent-studio/contracts';
import { RedisService } from '../infra/redis.service.js';

type Listener = () => void;

/**
 * Run 事件通知订阅（14 DES-002）：进程内共用一条 Redis 订阅连接，按 Run 频道分发给各 SSE 连接。
 * 通知只是“有新事件”的信号，连接收到后从数据库按序号读取；通知丢失由连接的兜底补拉覆盖。
 */
@Injectable()
export class RunEventsHub implements OnModuleDestroy {
  private readonly logger = new Logger(RunEventsHub.name);
  private sub: Redis | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(private readonly redis: RedisService) {}

  private connection(): Redis {
    if (!this.sub) {
      // 订阅连接需要离线队列（断线重连后自动重新订阅）
      this.sub = this.redis.client.duplicate({
        enableOfflineQueue: true,
        maxRetriesPerRequest: null,
      });
      this.sub.on('error', () => {});
      this.sub.on('message', (channel: string) => {
        for (const fn of this.listeners.get(channel) ?? []) {
          try {
            fn();
          } catch (e) {
            this.logger.warn(`run event listener failed: ${(e as Error).message}`);
          }
        }
      });
    }
    return this.sub;
  }

  /** 订阅 Run 的事件通知，返回取消订阅函数。订阅失败不抛出（连接靠兜底补拉继续工作）。 */
  subscribe(runId: string, fn: Listener): () => void {
    const channel = runChannel(runId);
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
      this.connection()
        .subscribe(channel)
        .catch((e: unknown) => this.logger.warn(`subscribe failed: ${(e as Error).message}`));
    }
    set.add(fn);
    return () => {
      const s = this.listeners.get(channel);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) {
        this.listeners.delete(channel);
        this.sub?.unsubscribe(channel).catch(() => {});
      }
    };
  }

  onModuleDestroy(): void {
    this.sub?.disconnect();
    this.sub = null;
    this.listeners.clear();
  }
}
