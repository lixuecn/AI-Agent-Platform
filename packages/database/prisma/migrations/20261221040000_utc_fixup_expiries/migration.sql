-- 10 CR2：校正切换 UTC 会话时区前由 ORM 写入的有效期。
-- 旧客户端（adapter-pg 未固定时区）把应用的 UTC 时间按数据库会话时区解释后存储，
-- 存储值比真实时间晚“UTC 墙上时间 - 当地墙上时间”（America/Los_Angeles 冬季 8 小时、夏季 7 小时）。
-- 切换后读回的有效期因此变长，已过期的会话、域名验证可能重新有效。
-- 按每行的时间点计算偏移（含夏令时）并减去；只向更早方向校正，只会缩短有效期。
-- 数据库默认时区为 UTC 时偏移为 0，不改变任何数据。迁移由 prisma migrate 用数据库默认时区执行，只执行一次。

UPDATE "sessions"
SET "expires_at" = "expires_at" - (("expires_at" AT TIME ZONE 'UTC') - ("expires_at" AT TIME ZONE current_setting('TimeZone')))
WHERE ("expires_at" AT TIME ZONE 'UTC') > ("expires_at" AT TIME ZONE current_setting('TimeZone'));

UPDATE "host_verifications"
SET "expires_at" = "expires_at" - (("expires_at" AT TIME ZONE 'UTC') - ("expires_at" AT TIME ZONE current_setting('TimeZone')))
WHERE ("expires_at" AT TIME ZONE 'UTC') > ("expires_at" AT TIME ZONE current_setting('TimeZone'));

UPDATE "host_verifications"
SET "valid_until" = "valid_until" - (("valid_until" AT TIME ZONE 'UTC') - ("valid_until" AT TIME ZONE current_setting('TimeZone')))
WHERE "valid_until" IS NOT NULL
  AND ("valid_until" AT TIME ZONE 'UTC') > ("valid_until" AT TIME ZONE current_setting('TimeZone'));
