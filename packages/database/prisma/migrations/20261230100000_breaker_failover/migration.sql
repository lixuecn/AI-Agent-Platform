-- CreateEnum
CREATE TYPE "BreakerState" AS ENUM ('CLOSED', 'OPEN', 'HALF_OPEN');

-- CreateEnum
CREATE TYPE "SwitchRequestStatus" AS ENUM ('PENDING', 'CONFIRMED', 'REJECTED', 'EXPIRED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "AssignmentStatus" ADD VALUE 'REPLACED';

-- AlterEnum
ALTER TYPE "NodeRunStatus" ADD VALUE 'WAITING_CONFIRMATION';

-- DropIndex
DROP INDEX "quote_items_quote_id_subtask_key_key";

-- DropIndex
DROP INDEX "task_assignments_run_id_subtask_id_key";

-- AlterTable
ALTER TABLE "agent_invocations" ADD COLUMN     "replaced_node_run_id" UUID,
ALTER COLUMN "node_run_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "data_consents" ADD COLUMN     "allow_auto_switch" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "node_runs" ADD COLUMN     "switch_count" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "quote_items" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "task_assignments" ADD COLUMN     "attempt" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "agent_breakers" (
    "agent_id" UUID NOT NULL,
    "state" "BreakerState" NOT NULL DEFAULT 'CLOSED',
    "cooldown_ms" INTEGER NOT NULL DEFAULT 120000,
    "open_until" TIMESTAMPTZ(3),
    "probe_invocation_id" UUID,
    "closed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_breakers_pkey" PRIMARY KEY ("agent_id")
);

-- CreateTable
CREATE TABLE "agent_breaker_events" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "from_state" "BreakerState" NOT NULL,
    "to_state" "BreakerState" NOT NULL,
    "reason" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_breaker_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_call_outcomes" (
    "invocation_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "code" TEXT,
    "observed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_call_outcomes_pkey" PRIMARY KEY ("invocation_id")
);

-- CreateTable
CREATE TABLE "switch_requests" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "node_run_id" UUID NOT NULL,
    "status" "SwitchRequestStatus" NOT NULL DEFAULT 'PENDING',
    "reasons" TEXT[],
    "failure_code" TEXT NOT NULL,
    "failure_message" TEXT NOT NULL,
    "from_agent_id" UUID NOT NULL,
    "from_agent_version_id" UUID NOT NULL,
    "from_quote_item_id" UUID NOT NULL,
    "to_agent_id" UUID NOT NULL,
    "to_agent_version_id" UUID NOT NULL,
    "to_price_version_id" UUID NOT NULL,
    "to_service_credits" INTEGER NOT NULL,
    "capability_id" TEXT NOT NULL,
    "view" JSONB NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),
    "resolved_by_id" UUID,

    CONSTRAINT "switch_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "agent_breakers_state_open_until_idx" ON "agent_breakers"("state", "open_until");

-- CreateIndex
CREATE INDEX "agent_breaker_events_agent_id_created_at_idx" ON "agent_breaker_events"("agent_id", "created_at");

-- CreateIndex
CREATE INDEX "agent_call_outcomes_agent_id_observed_at_idx" ON "agent_call_outcomes"("agent_id", "observed_at");

-- CreateIndex
CREATE INDEX "switch_requests_run_id_created_at_idx" ON "switch_requests"("run_id", "created_at");

-- CreateIndex
CREATE INDEX "switch_requests_status_expires_at_idx" ON "switch_requests"("status", "expires_at");

-- CreateIndex
CREATE INDEX "agent_invocations_replaced_node_run_id_idx" ON "agent_invocations"("replaced_node_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "quote_items_quote_id_subtask_key_revision_key" ON "quote_items"("quote_id", "subtask_key", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "task_assignments_run_id_subtask_id_attempt_key" ON "task_assignments"("run_id", "subtask_id", "attempt");

-- AddForeignKey
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_replaced_node_run_id_fkey" FOREIGN KEY ("replaced_node_run_id") REFERENCES "node_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_breakers" ADD CONSTRAINT "agent_breakers_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_breaker_events" ADD CONSTRAINT "agent_breaker_events_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "switch_requests" ADD CONSTRAINT "switch_requests_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "switch_requests" ADD CONSTRAINT "switch_requests_node_run_id_fkey" FOREIGN KEY ("node_run_id") REFERENCES "node_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ───────────── 21：约束（Prisma 不管理 CHECK 与部分索引） ─────────────
ALTER TABLE "node_runs" ADD CONSTRAINT "node_runs_switch_count_check" CHECK ("switch_count" BETWEEN 0 AND 2);
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_attempt_check" CHECK ("attempt" BETWEEN 0 AND 2);
ALTER TABLE "quote_items" ADD CONSTRAINT "quote_items_revision_check" CHECK ("revision" >= 0);
-- 调用要么属于当前节点，要么是被切换取代的历史调用（只有终态调用能被取代）
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_node_check" CHECK (
  ("node_run_id" IS NOT NULL AND "replaced_node_run_id" IS NULL)
  OR ("node_run_id" IS NULL AND "replaced_node_run_id" IS NOT NULL
      AND "status" IN ('FAILED', 'CANCELLED')));
ALTER TABLE "agent_call_outcomes" ADD CONSTRAINT "agent_call_outcomes_kind_check"
  CHECK ("kind" IN ('SUCCESS', 'FAILURE', 'IGNORED'));
ALTER TABLE "agent_breakers" ADD CONSTRAINT "agent_breakers_state_check" CHECK (
  "cooldown_ms" BETWEEN 1000 AND 1800000
  AND ("state" <> 'OPEN' OR "open_until" IS NOT NULL)
  AND ("state" = 'HALF_OPEN' OR "probe_invocation_id" IS NULL));
ALTER TABLE "switch_requests" ADD CONSTRAINT "switch_requests_check" CHECK (
  "to_service_credits" >= 0
  AND (("status" = 'PENDING') = ("resolved_at" IS NULL)));
-- 每个节点同时只有一个待确认请求
CREATE UNIQUE INDEX "switch_requests_pending_key" ON "switch_requests" ("node_run_id") WHERE "status" = 'PENDING';
