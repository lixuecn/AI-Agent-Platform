-- 03 REQ-001：03 上线前已注册的用户补开积分账户（余额 0，不补发注册赠送；需要时由管理员调整）。
INSERT INTO "credit_accounts" ("user_id", "available", "held", "updated_at")
SELECT "id", 0, 0, CURRENT_TIMESTAMP FROM "users"
ON CONFLICT ("user_id") DO NOTHING;
