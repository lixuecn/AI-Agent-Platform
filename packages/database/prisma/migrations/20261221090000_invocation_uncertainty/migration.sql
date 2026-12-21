-- 13 CR：跨尝试持久化"可能已执行"，重试后到期/失败不再误释放冻结
ALTER TABLE "agent_invocations" ADD COLUMN "may_have_executed" BOOLEAN NOT NULL DEFAULT false;
