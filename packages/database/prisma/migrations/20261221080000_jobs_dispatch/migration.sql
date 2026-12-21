-- CreateEnum
CREATE TYPE "QuoteStatus" AS ENUM ('ACTIVE', 'USED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "JobMode" AS ENUM ('AGENT', 'AUTO');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('QUEUED', 'RUNNING', 'REVIEWING', 'COMPLETED', 'FAILED', 'CANCELLED', 'DISPUTED');

-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('QUEUED', 'RUNNING', 'WAITING_EXTERNAL', 'RETRY_WAIT', 'CANCEL_REQUESTED', 'UNKNOWN_OUTCOME', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "NodeRunStatus" AS ENUM ('PENDING', 'READY', 'RUNNING', 'WAITING_EXTERNAL', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "InvocationStatus" AS ENUM ('PREPARED', 'SENT', 'RETRY_WAIT', 'ACCEPTED', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AssignmentStatus" AS ENUM ('PROPOSED', 'ACCEPTED', 'DISPATCHED', 'DECLINED', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "quotes" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "job_id" UUID,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "mode" "JobMode" NOT NULL,
    "input" JSONB NOT NULL,
    "attachment_ids" UUID[],
    "input_digest" TEXT NOT NULL,
    "budget_credits" INTEGER NOT NULL,
    "service_credits" INTEGER NOT NULL,
    "platform_fee" INTEGER NOT NULL,
    "total" INTEGER NOT NULL,
    "fee_rule_version" INTEGER NOT NULL,
    "data_recipients" JSONB NOT NULL,
    "alternatives" JSONB NOT NULL DEFAULT '[]',
    "deadline" TIMESTAMPTZ(3),
    "status" "QuoteStatus" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "quotes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quote_items" (
    "id" UUID NOT NULL,
    "quote_id" UUID NOT NULL,
    "subtask_key" TEXT NOT NULL,
    "capability_id" TEXT NOT NULL,
    "agent_id" UUID NOT NULL,
    "agent_version_id" UUID NOT NULL,
    "price_version_id" UUID NOT NULL,
    "service_credits" INTEGER NOT NULL,
    "score" DOUBLE PRECISION,
    "reasons" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quote_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "jobs" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "mode" "JobMode" NOT NULL,
    "input" JSONB NOT NULL,
    "attachment_ids" UUID[],
    "budget_credits" INTEGER NOT NULL,
    "quote_id" UUID NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'QUEUED',
    "current_run_id" UUID,
    "deadline" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subtasks" (
    "id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "capability_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subtasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_assignments" (
    "id" UUID NOT NULL,
    "subtask_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "quote_item_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "agent_version_id" UUID NOT NULL,
    "score" DOUBLE PRECISION,
    "reasons" JSONB NOT NULL DEFAULT '[]',
    "status" "AssignmentStatus" NOT NULL DEFAULT 'PROPOSED',
    "accepted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "runs" (
    "id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "run_no" INTEGER NOT NULL,
    "quote_id" UUID NOT NULL,
    "hold_id" UUID NOT NULL,
    "status" "RunStatus" NOT NULL DEFAULT 'QUEUED',
    "last_event_seq" INTEGER NOT NULL DEFAULT 0,
    "error_code" TEXT,
    "error_message" TEXT,
    "cancel_requested_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "node_runs" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "node_key" TEXT NOT NULL,
    "assignment_id" UUID NOT NULL,
    "status" "NodeRunStatus" NOT NULL DEFAULT 'PENDING',
    "ready_at" TIMESTAMPTZ(3),
    "output_text" TEXT,
    "output_key" TEXT,
    "output" JSONB,
    "artifacts" JSONB NOT NULL DEFAULT '[]',
    "simulated" BOOLEAN,
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "node_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_invocations" (
    "id" UUID NOT NULL,
    "node_run_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "agent_version_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "input_digest" TEXT NOT NULL,
    "status" "InvocationStatus" NOT NULL DEFAULT 'PREPARED',
    "external_task_id" TEXT,
    "lease_fence" BIGINT,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "poll_count" INTEGER NOT NULL DEFAULT 0,
    "poll_after_ms" INTEGER,
    "next_poll_at" TIMESTAMPTZ(3),
    "next_retry_at" TIMESTAMPTZ(3),
    "deadline" TIMESTAMPTZ(3) NOT NULL,
    "error_class" TEXT,
    "error_code" TEXT,
    "error_message" TEXT,
    "late_result" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_invocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invocation_attempts" (
    "id" UUID NOT NULL,
    "invocation_id" UUID NOT NULL,
    "attempt_no" INTEGER NOT NULL,
    "request_id" TEXT NOT NULL,
    "status_code" INTEGER,
    "error_class" TEXT,
    "error_code" TEXT,
    "latency_ms" INTEGER,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "invocation_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "data_consents" (
    "id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "quote_id" UUID NOT NULL,
    "recipients" JSONB NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "data_consents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attachments" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "storage_key" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "job_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_events" (
    "run_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_events_pkey" PRIMARY KEY ("run_id","seq")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "topic" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "dedup_key" TEXT NOT NULL,
    "delay_ms" INTEGER NOT NULL DEFAULT 0,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "response_status" INTEGER NOT NULL,
    "response_body" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "quotes_owner_id_created_at_idx" ON "quotes"("owner_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "quote_items_quote_id_subtask_key_key" ON "quote_items"("quote_id", "subtask_key");

-- CreateIndex
CREATE UNIQUE INDEX "jobs_quote_id_key" ON "jobs"("quote_id");

-- CreateIndex
CREATE UNIQUE INDEX "jobs_current_run_id_key" ON "jobs"("current_run_id");

-- CreateIndex
CREATE INDEX "jobs_owner_id_created_at_idx" ON "jobs"("owner_id", "created_at");

-- CreateIndex
CREATE INDEX "jobs_owner_id_status_idx" ON "jobs"("owner_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "subtasks_job_id_key_key" ON "subtasks"("job_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "task_assignments_run_id_subtask_id_key" ON "task_assignments"("run_id", "subtask_id");

-- CreateIndex
CREATE UNIQUE INDEX "runs_hold_id_key" ON "runs"("hold_id");

-- CreateIndex
CREATE INDEX "runs_status_updated_at_idx" ON "runs"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "runs_job_id_run_no_key" ON "runs"("job_id", "run_no");

-- CreateIndex
CREATE INDEX "node_runs_status_updated_at_idx" ON "node_runs"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "node_runs_run_id_node_key_key" ON "node_runs"("run_id", "node_key");

-- CreateIndex
CREATE UNIQUE INDEX "agent_invocations_node_run_id_key" ON "agent_invocations"("node_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_invocations_idempotency_key_key" ON "agent_invocations"("idempotency_key");

-- CreateIndex
CREATE INDEX "agent_invocations_status_updated_at_idx" ON "agent_invocations"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_invocations_agent_version_id_external_task_id_key" ON "agent_invocations"("agent_version_id", "external_task_id");

-- CreateIndex
CREATE UNIQUE INDEX "invocation_attempts_invocation_id_attempt_no_key" ON "invocation_attempts"("invocation_id", "attempt_no");

-- CreateIndex
CREATE UNIQUE INDEX "data_consents_run_id_key" ON "data_consents"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "attachments_storage_key_key" ON "attachments"("storage_key");

-- CreateIndex
CREATE INDEX "attachments_owner_id_created_at_idx" ON "attachments"("owner_id", "created_at");

-- CreateIndex
CREATE INDEX "attachments_job_id_idx" ON "attachments"("job_id");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_dedup_key_key" ON "outbox_events"("dedup_key");

-- CreateIndex
CREATE INDEX "outbox_events_status_next_attempt_at_idx" ON "outbox_events"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_records_user_id_scope_key_key" ON "idempotency_records"("user_id", "scope", "key");

-- AddForeignKey
-- 03/11 时期的历史冻结可能引用尚不存在的任务：只约束新写入
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_quote_id_fkey" FOREIGN KEY ("quote_id") REFERENCES "quotes"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_items" ADD CONSTRAINT "quote_items_quote_id_fkey" FOREIGN KEY ("quote_id") REFERENCES "quotes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_items" ADD CONSTRAINT "quote_items_agent_version_id_fkey" FOREIGN KEY ("agent_version_id") REFERENCES "agent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_items" ADD CONSTRAINT "quote_items_price_version_id_fkey" FOREIGN KEY ("price_version_id") REFERENCES "agent_pricing"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_current_run_id_fkey" FOREIGN KEY ("current_run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subtasks" ADD CONSTRAINT "subtasks_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_subtask_id_fkey" FOREIGN KEY ("subtask_id") REFERENCES "subtasks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_quote_item_id_fkey" FOREIGN KEY ("quote_item_id") REFERENCES "quote_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_agent_version_id_fkey" FOREIGN KEY ("agent_version_id") REFERENCES "agent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_quote_id_fkey" FOREIGN KEY ("quote_id") REFERENCES "quotes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_hold_id_fkey" FOREIGN KEY ("hold_id") REFERENCES "credit_holds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "node_runs" ADD CONSTRAINT "node_runs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "node_runs" ADD CONSTRAINT "node_runs_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "task_assignments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_node_run_id_fkey" FOREIGN KEY ("node_run_id") REFERENCES "node_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_agent_version_id_fkey" FOREIGN KEY ("agent_version_id") REFERENCES "agent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invocation_attempts" ADD CONSTRAINT "invocation_attempts_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "agent_invocations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data_consents" ADD CONSTRAINT "data_consents_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data_consents" ADD CONSTRAINT "data_consents_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "idempotency_records" ADD CONSTRAINT "idempotency_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ───────────── 13：约束与触发器（Prisma 不管理 CHECK、部分索引与触发器） ─────────────

ALTER TABLE "quotes" ADD CONSTRAINT "quotes_amounts_check" CHECK (
  "budget_credits" >= 0 AND "service_credits" >= 0 AND "platform_fee" >= 0
  AND "total" = "service_credits" + "platform_fee");
ALTER TABLE "quote_items" ADD CONSTRAINT "quote_items_credits_check" CHECK ("service_credits" >= 0);
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_budget_check" CHECK ("budget_credits" > 0);
ALTER TABLE "runs" ADD CONSTRAINT "runs_run_no_check" CHECK ("run_no" >= 1 AND "last_event_seq" >= 0);
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_seq_check" CHECK ("seq" >= 1);
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocations_counts_check" CHECK (
  "attempt_count" BETWEEN 0 AND 3 AND "poll_count" >= 0);
ALTER TABLE "invocation_attempts" ADD CONSTRAINT "invocation_attempts_no_check" CHECK ("attempt_no" BETWEEN 1 AND 3);
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_size_check" CHECK ("size" > 0 AND "size" <= 10485760);
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_check" CHECK ("attempts" >= 0 AND "delay_ms" >= 0);

-- 派发器只扫描待投递事件
CREATE INDEX "outbox_events_pending_idx" ON "outbox_events" ("next_attempt_at") WHERE "status" = 'PENDING';

-- 事件追加式：禁止修改与删除（复用 03 的 forbid_mutation）
CREATE TRIGGER "run_events_append_only" BEFORE UPDATE OR DELETE ON "run_events"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();

-- 终态不可逆（REQ-004）：应用层条件更新之外的兜底，迟到结果不能回退终态
CREATE FUNCTION "forbid_leaving_terminal"() RETURNS trigger AS $$
BEGIN
  IF OLD."status"::text = ANY (TG_ARGV) AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION '% % is terminal (%), cannot change to %',
      TG_TABLE_NAME, OLD."id", OLD."status", NEW."status" USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "runs_terminal" BEFORE UPDATE OF "status" ON "runs"
  FOR EACH ROW EXECUTE FUNCTION "forbid_leaving_terminal"('SUCCEEDED', 'FAILED', 'CANCELLED');
CREATE TRIGGER "node_runs_terminal" BEFORE UPDATE OF "status" ON "node_runs"
  FOR EACH ROW EXECUTE FUNCTION "forbid_leaving_terminal"('SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED');
CREATE TRIGGER "agent_invocations_terminal" BEFORE UPDATE OF "status" ON "agent_invocations"
  FOR EACH ROW EXECUTE FUNCTION "forbid_leaving_terminal"('SUCCEEDED', 'FAILED', 'CANCELLED');
CREATE TRIGGER "jobs_terminal" BEFORE UPDATE OF "status" ON "jobs"
  FOR EACH ROW EXECUTE FUNCTION "forbid_leaving_terminal"('COMPLETED');
