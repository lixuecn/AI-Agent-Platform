-- 16 成果验收、结算与评价：验收处理单、评价与举报、评分统计、站内通知、对账告警；
-- 任务增加待验收计时与部分交付标记；奖励流水补任务、报价项、调用外键（11/13 移交，NOT VALID 不回溯历史行）。
-- CreateEnum
CREATE TYPE "ReviewCaseKind" AS ENUM ('REJECTED', 'OVERDUE');

-- CreateEnum
CREATE TYPE "ReviewCaseStatus" AS ENUM ('OPEN', 'MANUAL', 'REDONE', 'ACCEPTED', 'SETTLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "AgentReviewStatus" AS ENUM ('VISIBLE', 'HIDDEN');

-- AlterTable
ALTER TABLE "jobs" ADD COLUMN     "completed_at" TIMESTAMPTZ(3),
ADD COLUMN     "partial_delivery" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "review_reminded_at" TIMESTAMPTZ(3),
ADD COLUMN     "reviewing_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "review_cases" (
    "id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "kind" "ReviewCaseKind" NOT NULL,
    "status" "ReviewCaseStatus" NOT NULL,
    "reason" TEXT,
    "expectation" TEXT,
    "over_limit" BOOLEAN NOT NULL DEFAULT false,
    "new_run_id" UUID,
    "handled_by" UUID,
    "handled_at" TIMESTAMPTZ(3),
    "note" TEXT,
    "escalated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "review_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reviews" (
    "id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "reviewer_id" UUID NOT NULL,
    "rating" SMALLINT NOT NULL,
    "comment" TEXT NOT NULL DEFAULT '',
    "status" "AgentReviewStatus" NOT NULL DEFAULT 'VISIBLE',
    "counted" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "review_reports" (
    "id" UUID NOT NULL,
    "review_id" UUID NOT NULL,
    "reporter_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_rating_stats" (
    "agent_id" UUID NOT NULL,
    "avg_rating" DOUBLE PRECISION,
    "sample_count" INTEGER NOT NULL DEFAULT 0,
    "window_days" INTEGER NOT NULL,
    "success_rate" DOUBLE PRECISION,
    "success_samples" INTEGER NOT NULL DEFAULT 0,
    "quality" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "accepted_30d" INTEGER NOT NULL DEFAULT 0,
    "refreshed_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_rating_stats_pkey" PRIMARY KEY ("agent_id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "job_id" UUID,
    "business_key" TEXT NOT NULL,
    "read_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reconcile_alerts" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "business_key" TEXT NOT NULL,
    "detail" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reconcile_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "review_cases_run_id_key" ON "review_cases"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "review_cases_new_run_id_key" ON "review_cases"("new_run_id");

-- CreateIndex
CREATE INDEX "review_cases_job_id_created_at_idx" ON "review_cases"("job_id", "created_at");

-- CreateIndex
CREATE INDEX "review_cases_status_created_at_idx" ON "review_cases"("status", "created_at");

-- CreateIndex
CREATE INDEX "reviews_agent_id_created_at_idx" ON "reviews"("agent_id", "created_at");

-- CreateIndex
CREATE INDEX "reviews_reviewer_id_agent_id_created_at_idx" ON "reviews"("reviewer_id", "agent_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "reviews_job_id_agent_id_reviewer_id_key" ON "reviews"("job_id", "agent_id", "reviewer_id");

-- CreateIndex
CREATE UNIQUE INDEX "review_reports_review_id_reporter_id_key" ON "review_reports"("review_id", "reporter_id");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_business_key_key" ON "notifications"("business_key");

-- CreateIndex
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "reconcile_alerts_business_key_key" ON "reconcile_alerts"("business_key");

-- CreateIndex
CREATE INDEX "reconcile_alerts_created_at_idx" ON "reconcile_alerts"("created_at");

-- CreateIndex
CREATE INDEX "jobs_status_reviewing_at_idx" ON "jobs"("status", "reviewing_at");

-- AddForeignKey
ALTER TABLE "developer_reward_ledger" ADD CONSTRAINT "developer_reward_ledger_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "developer_reward_ledger" ADD CONSTRAINT "developer_reward_ledger_quote_item_id_fkey" FOREIGN KEY ("quote_item_id") REFERENCES "quote_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "developer_reward_ledger" ADD CONSTRAINT "developer_reward_ledger_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "agent_invocations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_new_run_id_fkey" FOREIGN KEY ("new_run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_handled_by_fkey" FOREIGN KEY ("handled_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_reviewer_id_fkey" FOREIGN KEY ("reviewer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_review_id_fkey" FOREIGN KEY ("review_id") REFERENCES "reviews"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_rating_stats" ADD CONSTRAINT "agent_rating_stats_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- 约束（16 REQ-003.01 / REQ-005）
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rating_range" CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_comment_length" CHECK (char_length("comment") <= 1000);
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_reason_length"
  CHECK ("reason" IS NULL OR char_length("reason") BETWEEN 10 AND 1000);
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_expectation_length"
  CHECK ("expectation" IS NULL OR char_length("expectation") <= 1000);
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_rejected_has_reason"
  CHECK ("kind" <> 'REJECTED' OR "reason" IS NOT NULL);
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_reason_length"
  CHECK (char_length("reason") BETWEEN 1 AND 500);

-- 拒绝记录不可修改（REQ-003.01）：原因与期望一经写入不能再改，处理单不能删除
CREATE OR REPLACE FUNCTION review_case_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'review cases cannot be deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.reason IS NOT NULL AND NEW.reason IS DISTINCT FROM OLD.reason)
     OR (OLD.reason IS NOT NULL AND NEW.expectation IS DISTINCT FROM OLD.expectation)
     OR NEW.job_id IS DISTINCT FROM OLD.job_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR (OLD.new_run_id IS NOT NULL AND NEW.new_run_id IS DISTINCT FROM OLD.new_run_id) THEN
    RAISE EXCEPTION 'review case record is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER review_cases_immutable
  BEFORE UPDATE OR DELETE ON "review_cases"
  FOR EACH ROW EXECUTE FUNCTION review_case_guard();
