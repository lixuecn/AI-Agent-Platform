-- AlterTable
ALTER TABLE "agent_invocations" ADD COLUMN     "claim_event_id" UUID,
ADD COLUMN     "claimed_outcome" TEXT;

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "delta_truncated" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "agent_invocations_id_agent_id_key" ON "agent_invocations"("id", "agent_id");

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_invocation_id_agent_id_fkey" FOREIGN KEY ("invocation_id", "agent_id") REFERENCES "agent_invocations"("id", "agent_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- 20 CR 第 1 轮：终态声明取值、密钥存活态完整性、流式字节上限
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_claimed_outcome_check"
  CHECK ("claimed_outcome" IS NULL OR "claimed_outcome" IN ('SUCCEEDED', 'FAILED', 'CANCELLED'));
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_claim_pair_check"
  CHECK (("claimed_outcome" IS NULL) = ("claim_event_id" IS NULL));
ALTER TABLE "agent_webhook_secrets" ADD CONSTRAINT "agent_webhook_secrets_live_check"
  CHECK ("destroyed_at" IS NOT NULL OR ("ciphertext" IS NOT NULL AND "iv" IS NOT NULL AND "auth_tag" IS NOT NULL AND "wrapped_key" IS NOT NULL));
ALTER TABLE "runs" ADD CONSTRAINT "runs_delta_bytes_max_check" CHECK ("delta_bytes" <= 262144);
