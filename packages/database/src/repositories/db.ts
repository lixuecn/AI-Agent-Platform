import type { PrismaClient } from '../generated/prisma/client';
import type { TransactionClient } from '../generated/prisma/internal/prismaNamespace';

export type { TransactionClient };
/** 仓储方法接受完整客户端或调用方事务内的客户端。 */
export type Db = PrismaClient | TransactionClient;

function isRootClient(db: Db): db is PrismaClient {
  return typeof (db as PrismaClient).$transaction === 'function';
}

/** 已在事务内则直接执行；否则开启事务（多步写入必须原子）。 */
export function inTransaction<T>(db: Db, fn: (tx: TransactionClient) => Promise<T>): Promise<T> {
  return isRootClient(db) ? db.$transaction(fn) : fn(db);
}
