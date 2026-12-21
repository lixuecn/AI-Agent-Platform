-- 10 CR G2-01/G2-09：指标回算水位与索引
CREATE TABLE "metrics_rollup_state" (
    "id" TEXT NOT NULL,
    "watermark" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "metrics_rollup_state_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "agent_invocations_updated_at_idx" ON "agent_invocations"("updated_at");

CREATE INDEX "agent_metrics_window_start_idx" ON "agent_metrics"("window_start");
