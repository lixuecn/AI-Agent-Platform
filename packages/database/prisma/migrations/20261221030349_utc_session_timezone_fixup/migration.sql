-- 10 CR：createPrismaClient 改为会话时区 UTC。此前在非 UTC 时区的数据库上，ORM 写入的时间按会话时区存储，
-- 切换后读回会偏移（例如 America/Los_Angeles 晚 8 小时），可能让已过期的一次性凭证重新有效。
-- 保守处理：作废全部未使用的密码重置令牌（30 分钟有效，用户重新申请即可）；会话的过期时间不超过“现在 + 7 天”。
UPDATE "password_reset_tokens" SET "expires_at" = now()
WHERE "used_at" IS NULL AND "expires_at" > now();

UPDATE "sessions" SET "expires_at" = now() + interval '7 days'
WHERE "expires_at" > now() + interval '7 days';
