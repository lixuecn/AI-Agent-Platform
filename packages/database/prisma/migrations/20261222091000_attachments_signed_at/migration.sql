-- 13 CR 第 3 轮：持久化附件地址的实际签发时刻，重新签发后的后续重试沿用新地址
ALTER TABLE "agent_invocations" ADD COLUMN "attachments_signed_at" TIMESTAMPTZ(3);
