import path from 'node:path';
import { config } from 'dotenv';

/** 读取仓库根目录 .env，已存在的进程环境变量优先（CI 中直接注入）。 */
export function rootEnv() {
  const parsed = config({ path: path.resolve(import.meta.dirname, '.env'), quiet: true, processEnv: {} }).parsed ?? {};
  const merged = { ...parsed };
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) merged[k] = v;
  return merged;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** 规范化 Redis 地址：主机（回环地址视为同一个）、端口（默认 6379）、库号（默认 0）。 */
function redisIdentity(url) {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  const db = Number(u.pathname.replace(/^\//, '') || u.searchParams.get('db') || 0);
  return `${LOOPBACK.has(host) ? 'loopback' : host}:${u.port || '6379'}/${db}`;
}

/**
 * 测试会 flushdb 测试 Redis：必须确认它与应用 Redis 不是同一个库。
 * 只比较字符串不够，redis://localhost:6379 与 redis://127.0.0.1:6379/0 是同一个库。
 */
export function assertIsolatedRedis(testUrl, appUrl) {
  if (!testUrl) throw new Error('REDIS_URL_TEST 未设置，测试需要独立的 Redis 库');
  if (appUrl && redisIdentity(testUrl) === redisIdentity(appUrl)) {
    throw new Error('REDIS_URL_TEST 与 REDIS_URL 指向同一个 Redis 库，拒绝运行（会清空开发数据）');
  }
  return testUrl;
}
