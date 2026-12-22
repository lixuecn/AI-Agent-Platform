import {
  type CreateJobResponse,
  ErrorCode,
  IDEMPOTENCY_HEADER,
  idempotencyKeySchema,
  JOB_LIMITS,
} from '@agent-studio/contracts';
import type { TransactionClient } from '@agent-studio/database';
import { AppException } from '../common/errors/app-exception.js';

/** 默认作用域：受理（13 REQ-002.04） */
export const IDEMPOTENCY_SCOPE = 'jobs.create';

/** 解析 Idempotency-Key 请求头：缺失或格式不对时报错。 */
export function idempotencyKey(raw: string | undefined): string {
  if (!raw)
    throw new AppException(ErrorCode.IDEMPOTENCY_KEY_REQUIRED, '缺少 Idempotency-Key 请求头');
  const r = idempotencyKeySchema.safeParse(raw);
  if (!r.success)
    throw new AppException(ErrorCode.VALIDATION_FAILED, r.error.issues[0]!.message, [
      { path: IDEMPOTENCY_HEADER, message: r.error.issues[0]!.message },
    ]);
  return r.data;
}

export type Claim<T = CreateJobResponse> =
  { replayed: true; body: T; responseStatus: number } | { replayed: false; recordId: string };

/**
 * 幂等（REQ-002.04）：键按用户与作用域隔离，24 小时有效。插入与业务写入同事务：
 * 并发同键的插入在唯一索引上等待前者提交，之后读到记录并返回首次响应；前者回滚则由后者执行。
 */
export async function claimIdempotency<T = CreateJobResponse>(
  tx: TransactionClient,
  userId: string,
  key: string,
  hash: string,
  scope: string = IDEMPOTENCY_SCOPE,
): Promise<Claim<T>> {
  // 过期记录，以及旧版本遗留的“处理中”记录（现在认领与响应同事务提交，已提交的不会是 0）一并清理（R4-04）
  await tx.idempotencyRecord.deleteMany({
    where: { userId, scope, key, OR: [{ expiresAt: { lte: new Date() } }, { responseStatus: 0 }] },
  });
  const expiresAt = new Date(Date.now() + JOB_LIMITS.idempotencyTtlMs);
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO idempotency_records
      (id, user_id, scope, key, request_hash, response_status, response_body, expires_at)
    VALUES (gen_random_uuid(), ${userId}::uuid, ${scope}, ${key}, ${hash}, 0, '{}'::jsonb, ${expiresAt})
    ON CONFLICT (user_id, scope, key) DO NOTHING
    RETURNING id`;
  if (inserted[0]) return { replayed: false, recordId: inserted[0].id };
  const rec = await tx.idempotencyRecord.findUnique({
    where: { userId_scope_key: { userId, scope, key } },
  });
  if (!rec) throw new AppException(ErrorCode.CONFLICT, '请求正在处理，请稍后重试');
  if (rec.requestHash !== hash)
    throw new AppException(ErrorCode.IDEMPOTENCY_CONFLICT, '幂等键已用于不同的请求');
  return {
    replayed: true,
    body: rec.responseBody as unknown as T,
    responseStatus: rec.responseStatus,
  };
}
