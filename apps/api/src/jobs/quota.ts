import { ACTIVE_JOB_STATUSES, ErrorCode, JOB_LIMITS } from '@agent-studio/contracts';
import type { TransactionClient } from '@agent-studio/database';
import { AppException } from '../common/errors/app-exception.js';

/**
 * 受理配额（13 REQ-012）：锁住积分账户，同一用户的受理串行化后再计数。
 * 新建任务、重新执行与 16 的用户重做共用（重做也会产生新的进行中任务与新 Run）。
 * 调用方若持有任务行锁，须先锁任务再调用（锁顺序 任务 → 积分账户，与验收一致）。
 */
export async function assertJobQuota(tx: TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT user_id FROM credit_accounts WHERE user_id = ${userId}::uuid FOR UPDATE`;
  const active = await tx.job.count({
    where: {
      ownerId: userId,
      status: { in: [...ACTIVE_JOB_STATUSES] },
      // 结果待核对的不计入（13 CR 第 3 轮 N-05）
      NOT: { currentRun: { is: { status: 'UNKNOWN_OUTCOME' } } },
    },
  });
  if (active >= JOB_LIMITS.userMaxActiveJobs)
    throw new AppException(
      ErrorCode.QUOTA_EXCEEDED,
      `进行中的任务最多 ${JOB_LIMITS.userMaxActiveJobs} 个，请等待完成后再提交`,
    );
  const today = await tx.run.count({
    where: { job: { ownerId: userId }, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
  });
  if (today >= JOB_LIMITS.userMaxDailyJobs)
    throw new AppException(
      ErrorCode.QUOTA_EXCEEDED,
      `24 小时内最多受理 ${JOB_LIMITS.userMaxDailyJobs} 个任务`,
    );
}
