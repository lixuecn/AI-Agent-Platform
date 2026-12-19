import { Redis } from 'ioredis';

/** 单次探测 Redis：不自动重连，失败立即 reject，由外层退避重试。 */
export async function probeRedis(url: string, timeoutMs = 1000): Promise<void> {
  const probe = new Redis(url, {
    lazyConnect: true,
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
    connectTimeout: timeoutMs,
    enableOfflineQueue: false,
  });
  probe.on('error', () => {});
  try {
    await probe.connect();
    await probe.ping();
  } finally {
    probe.disconnect();
  }
}
