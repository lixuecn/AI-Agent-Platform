-- 09 长任务支持（2026-12-25）：接口测试拆成协议测试与后台端到端
-- CreateEnum
CREATE TYPE "AgentTestE2eStatus" AS ENUM ('PENDING', 'PASSED', 'FAILED');

-- AlterTable
ALTER TABLE "agent_test_records"
  ADD COLUMN "e2e_status" "AgentTestE2eStatus",
  ADD COLUMN "e2e_deadline" TIMESTAMPTZ(3),
  ADD COLUMN "e2e_poll_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "e2e_next_poll_at" TIMESTAMPTZ(3),
  ADD COLUMN "e2e_state" JSONB,
  ADD COLUMN "completed_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "agent_test_records_e2e_status_e2e_next_poll_at_idx" ON "agent_test_records"("e2e_status", "e2e_next_poll_at");
