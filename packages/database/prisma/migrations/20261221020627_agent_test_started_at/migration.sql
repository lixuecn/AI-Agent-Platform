-- AlterTable
ALTER TABLE "agent_test_records" ADD COLUMN     "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE INDEX "agent_test_records_agent_id_started_at_idx" ON "agent_test_records"("agent_id", "started_at");
