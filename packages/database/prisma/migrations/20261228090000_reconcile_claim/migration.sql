-- 18 CR I-01：核对查询认领。同一核对同时只有一个 Worker 向服务方查询，写回以认领令牌为条件。
ALTER TABLE "invocation_reconciliations" ADD COLUMN "claim_token" UUID;
ALTER TABLE "invocation_reconciliations" ADD COLUMN "claimed_until" TIMESTAMPTZ(3);
