-- 13 CR 第 3 轮：记录远端可能仍在执行的最晚时刻，安全过期按它计算（不再按首次执行期限）
ALTER TABLE "agent_invocations" ADD COLUMN "remote_end_at" TIMESTAMPTZ(3);
