-- 18 管理后台：未知结果核对记录、告警确认。

-- CreateTable
CREATE TABLE "invocation_reconciliations" (
    "id" UUID NOT NULL,
    "invocation_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "resolution" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "external_task_id" TEXT,
    "reject_reason" TEXT,
    "actor_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "invocation_reconciliations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invocation_reconciliations_resolution_check" CHECK ("resolution" IN ('succeeded', 'failed')),
    CONSTRAINT "invocation_reconciliations_status_check" CHECK ("status" IN ('PENDING', 'APPLIED', 'REJECTED')),
    -- 终态必有完成时间，拒绝必有原因
    CONSTRAINT "invocation_reconciliations_finished_check" CHECK (("status" = 'PENDING') = ("finished_at" IS NULL)),
    CONSTRAINT "invocation_reconciliations_reject_check" CHECK (("status" = 'REJECTED') = ("reject_reason" IS NOT NULL))
);

-- CreateTable
CREATE TABLE "alert_acks" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_id" UUID NOT NULL,
    "acked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alert_acks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "invocation_reconciliations_invocation_id_created_at_idx" ON "invocation_reconciliations"("invocation_id", "created_at");

-- CreateIndex
CREATE INDEX "invocation_reconciliations_status_created_at_idx" ON "invocation_reconciliations"("status", "created_at");

-- 同一调用最多一条进行中或已生效的核对（重复核对 409；被拒绝的之后可以再提交）
CREATE UNIQUE INDEX "invocation_reconciliations_active_key" ON "invocation_reconciliations"("invocation_id") WHERE "status" IN ('PENDING', 'APPLIED');

-- CreateIndex
CREATE UNIQUE INDEX "alert_acks_kind_key_key" ON "alert_acks"("kind", "key");

-- AddForeignKey
ALTER TABLE "invocation_reconciliations" ADD CONSTRAINT "invocation_reconciliations_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "agent_invocations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invocation_reconciliations" ADD CONSTRAINT "invocation_reconciliations_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_acks" ADD CONSTRAINT "alert_acks_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
