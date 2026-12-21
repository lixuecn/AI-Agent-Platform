import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export { PrismaClient };
export * from './generated/prisma/client';

/** 创建 PrismaClient（Prisma 7 需要显式 driver adapter）。 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  // 会话时区固定为 UTC：adapter-pg 传入的时间参数不带时区、读取 timestamptz 时也按 UTC 解释，
  // 数据库时区不是 UTC 时（如本机 America/Los_Angeles）ORM 写入的时间与 SQL 中的 now() 会相差数小时
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl, options: '-c TimeZone=UTC' }),
  });
}
