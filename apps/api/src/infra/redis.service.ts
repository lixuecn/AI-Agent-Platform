import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Redis } from 'ioredis';
import { ENV, type Env } from '../config/env.js';

function waitReady(conn: Redis, timeoutMs = 2000): Promise<void> {
  if (conn.status === 'ready') return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      conn.off('ready', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    conn.once('ready', done);
  });
}

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  /** 通用连接（健康检查、缓存、限流）。 */
  readonly client: Redis;
  /** BullMQ 生产者连接（API 只投递任务）：快速失败，Redis 不可用时请求立即返回 503 而不是挂起。
   *  maxRetriesPerRequest = null 只是 Worker 阻塞连接的要求，不适用于生产者。 */
  readonly queueConnection: Redis;

  constructor(@Inject(ENV) env: Env) {
    const common = { lazyConnect: false, enableOfflineQueue: false, connectTimeout: 1000 } as const;
    this.client = new Redis(env.REDIS_URL, { ...common, maxRetriesPerRequest: 1 });
    this.queueConnection = new Redis(env.REDIS_URL, { ...common, maxRetriesPerRequest: 1 });
    // 断线由健康检查反映，避免未处理的 error 事件导致进程崩溃
    this.client.on('error', () => {});
    this.queueConnection.on('error', () => {});
  }

  /** 启动时最多等待 2 秒连接就绪（离线队列已关闭，未就绪时命令会立即失败）；超时不阻塞启动，由健康检查反映。 */
  async onModuleInit(): Promise<void> {
    await Promise.all([waitReady(this.client), waitReady(this.queueConnection)]);
  }

  async onModuleDestroy(): Promise<void> {
    this.client.disconnect();
    this.queueConnection.disconnect();
  }
}
