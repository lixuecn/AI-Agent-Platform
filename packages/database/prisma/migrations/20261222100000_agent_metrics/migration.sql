-- 10 REQ-003：服务指标按 Agent 与小时窗口聚合
CREATE TABLE "agent_metrics" (
    "agent_id" UUID NOT NULL,
    "window_start" TIMESTAMPTZ(3) NOT NULL,
    "total" INTEGER NOT NULL DEFAULT 0,
    "succeeded" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "timed_out" INTEGER NOT NULL DEFAULT 0,
    "unknown" INTEGER NOT NULL DEFAULT 0,
    "cancelled" INTEGER NOT NULL DEFAULT 0,
    "p50_ms" INTEGER,
    "p95_ms" INTEGER,
    "queue_wait_p95_ms" INTEGER,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "agent_metrics_pkey" PRIMARY KEY ("agent_id", "window_start")
);

-- 按 Agent 与时间范围读取调用（指标回算、开发者调用记录、质量统计）
CREATE INDEX "agent_invocations_agent_id_created_at_idx" ON "agent_invocations"("agent_id", "created_at");
