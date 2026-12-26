-- AlterTable
ALTER TABLE "agent_invocations" ADD COLUMN     "cancel_attempt" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "cancel_attempted_at" TIMESTAMPTZ(3);


-- 20 CR 第 2 轮：远程取消最多 3 次，每次尝试以条件更新认领
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_cancel_attempt_check"
  CHECK ("cancel_attempt" BETWEEN 0 AND 3 AND (("cancel_attempt" = 0) = ("cancel_attempted_at" IS NULL)));
