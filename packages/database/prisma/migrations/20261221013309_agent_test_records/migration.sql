-- CreateEnum
CREATE TYPE "AgentTestMode" AS ENUM ('CONTRACT', 'SAMPLE');

-- CreateTable
CREATE TABLE "agent_test_records" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "draft_revision" INTEGER NOT NULL,
    "mode" "AgentTestMode" NOT NULL,
    "passed" BOOLEAN NOT NULL,
    "simulated" BOOLEAN,
    "duration_ms" INTEGER NOT NULL,
    "items" JSONB NOT NULL,
    "request_summary" JSONB,
    "response_summary" JSONB,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_test_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "agent_test_records_agent_id_mode_created_at_idx" ON "agent_test_records"("agent_id", "mode", "created_at");

-- AddForeignKey
ALTER TABLE "agent_test_records" ADD CONSTRAINT "agent_test_records_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
