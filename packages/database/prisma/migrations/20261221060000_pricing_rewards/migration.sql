-- 11 服务报价、平台费与贡献奖励

-- CreateEnum
CREATE TYPE "AgentPriceMode" AS ENUM ('FREE', 'FIXED');

-- CreateEnum
CREATE TYPE "RewardLedgerType" AS ENUM ('GRANT', 'REVERSAL');

-- CreateEnum
CREATE TYPE "RewardReversalReason" AS ENUM ('DISPUTE_OVERTURNED', 'ACCEPTANCE_REVOKED', 'ADMIN_CORRECTION');

-- AlterTable：价格版本引用由文本改为 UUID（11 接入前全部为空），回填后设为必填
ALTER TABLE "agent_versions" ALTER COLUMN "price_version_id" TYPE UUID USING "price_version_id"::uuid;

-- AlterTable
ALTER TABLE "credit_holds" ADD COLUMN     "platform_fee" INTEGER,
ADD COLUMN     "quote_id" UUID,
ADD COLUMN     "settlement_items" JSONB,
ADD COLUMN     "settlement_key" TEXT;

-- CreateTable
CREATE TABLE "agent_pricing" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "mode" "AgentPriceMode" NOT NULL,
    "credits" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_pricing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_fee_rules" (
    "version" INTEGER NOT NULL,
    "rate_bps" INTEGER NOT NULL,
    "min_credits" INTEGER NOT NULL DEFAULT 0,
    "effective_from" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_fee_rules_pkey" PRIMARY KEY ("version")
);

-- CreateTable
CREATE TABLE "developer_reward_accounts" (
    "developer_id" UUID NOT NULL,
    "balance" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "developer_reward_accounts_pkey" PRIMARY KEY ("developer_id")
);

-- CreateTable
CREATE TABLE "developer_reward_ledger" (
    "id" UUID NOT NULL,
    "developer_id" UUID NOT NULL,
    "business_key" TEXT NOT NULL,
    "type" "RewardLedgerType" NOT NULL,
    "reward_points" INTEGER NOT NULL,
    "agent_id" UUID,
    "agent_version_id" UUID,
    "job_id" UUID,
    "quote_item_id" UUID,
    "invocation_id" UUID,
    "service_credits" INTEGER,
    "reversal_of" UUID,
    "actor_id" UUID,
    "reason_code" "RewardReversalReason",
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "developer_reward_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_pricing_agent_id_version_key" ON "agent_pricing"("agent_id", "version");

-- CreateIndex
CREATE INDEX "platform_fee_rules_effective_from_idx" ON "platform_fee_rules"("effective_from");

-- CreateIndex
CREATE UNIQUE INDEX "developer_reward_ledger_business_key_key" ON "developer_reward_ledger"("business_key");

-- CreateIndex
CREATE UNIQUE INDEX "developer_reward_ledger_reversal_of_key" ON "developer_reward_ledger"("reversal_of");

-- CreateIndex
CREATE INDEX "developer_reward_ledger_developer_id_created_at_idx" ON "developer_reward_ledger"("developer_id", "created_at");

-- CreateIndex
CREATE INDEX "developer_reward_ledger_job_id_idx" ON "developer_reward_ledger"("job_id");

-- CreateIndex
CREATE UNIQUE INDEX "credit_holds_settlement_key_key" ON "credit_holds"("settlement_key");

-- 回填：为已有版本创建价格版本并关联（版本行不可变，回填期间临时停用封存触发器）
INSERT INTO "agent_pricing" ("id", "agent_id", "version", "mode", "credits", "created_at")
SELECT gen_random_uuid(), "agent_id", "version",
       CASE WHEN "price_mode" = 'fixed' THEN 'FIXED' ELSE 'FREE' END::"AgentPriceMode",
       CASE WHEN "price_mode" = 'fixed' THEN "price_credits" ELSE 0 END,
       "published_at"
FROM "agent_versions";
ALTER TABLE "agent_versions" DISABLE TRIGGER "agent_versions_immutable";
UPDATE "agent_versions" v SET "price_version_id" = p."id"
FROM "agent_pricing" p WHERE p."agent_id" = v."agent_id" AND p."version" = v."version";
ALTER TABLE "agent_versions" ENABLE TRIGGER "agent_versions_immutable";
-- 必填：用 CHECK 而不是 NOT NULL，插入时由触发器 agent_versions_price_version 自动补齐（ORM 层可不传）
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_price_version_required"
  CHECK ("price_version_id" IS NOT NULL);

-- AddForeignKey
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_price_version_id_fkey" FOREIGN KEY ("price_version_id") REFERENCES "agent_pricing"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_pricing" ADD CONSTRAINT "agent_pricing_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "developer_reward_accounts" ADD CONSTRAINT "developer_reward_accounts_developer_id_fkey" FOREIGN KEY ("developer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "developer_reward_ledger" ADD CONSTRAINT "developer_reward_ledger_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ───────────── 约束与不可变 ─────────────

-- 价格：free 为 0；fixed 为 1 到 100000（11 REQ-001，与 contracts AGENT_LIMITS.maxPriceCredits 一致）。
-- 07 曾允许固定报价到 1000000，回填的历史价格版本可能超出上限：价格已随版本冻结，保留原价；
-- 约束以 NOT VALID 添加，只约束新写入的价格版本，不校验存量。
ALTER TABLE "agent_pricing" ADD CONSTRAINT "agent_pricing_credits_by_mode"
  CHECK (("mode" = 'FREE' AND "credits" = 0) OR ("mode" = 'FIXED' AND "credits" BETWEEN 1 AND 100000)) NOT VALID;
CREATE TRIGGER "agent_pricing_immutable" BEFORE UPDATE OR DELETE ON "agent_pricing"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();

-- 平台费规则：费率 0–100%，最低收费非负；追加型
ALTER TABLE "platform_fee_rules" ADD CONSTRAINT "platform_fee_rules_range"
  CHECK ("version" >= 1 AND "rate_bps" BETWEEN 0 AND 10000 AND "min_credits" >= 0);
CREATE TRIGGER "platform_fee_rules_immutable" BEFORE UPDATE OR DELETE ON "platform_fee_rules"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
INSERT INTO "platform_fee_rules" ("version", "rate_bps", "min_credits") VALUES (1, 1000, 0);

-- 版本创建时：未指定价格版本则按版本的报价自动创建；指定时必须与版本的 Agent、版本号、报价一致
CREATE FUNCTION "agent_versions_price_version"() RETURNS trigger AS $$
DECLARE
  m "AgentPriceMode";
  c INTEGER;
  p RECORD;
BEGIN
  IF NEW."price_mode" = 'fixed' THEN
    m := 'FIXED'; c := NEW."price_credits";
  ELSIF NEW."price_mode" = 'free' THEN
    m := 'FREE'; c := 0;
  ELSE
    RAISE EXCEPTION 'unknown price_mode %', NEW."price_mode" USING ERRCODE = 'P0001';
  END IF;
  IF NEW."price_mode" = 'free' AND NEW."price_credits" <> 0 THEN
    RAISE EXCEPTION 'free agent version must have price_credits = 0' USING ERRCODE = 'P0001';
  END IF;
  IF NEW."price_version_id" IS NULL THEN
    INSERT INTO "agent_pricing" ("id", "agent_id", "version", "mode", "credits")
    VALUES (gen_random_uuid(), NEW."agent_id", NEW."version", m, c)
    RETURNING "id" INTO NEW."price_version_id";
  ELSE
    SELECT * INTO p FROM "agent_pricing" WHERE "id" = NEW."price_version_id";
    IF NOT FOUND OR p."agent_id" <> NEW."agent_id" OR p."version" <> NEW."version"
       OR p."mode" <> m OR p."credits" <> c THEN
      RAISE EXCEPTION 'price version does not match the agent version' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "agent_versions_price_version" BEFORE INSERT ON "agent_versions"
  FOR EACH ROW EXECUTE FUNCTION "agent_versions_price_version"();

-- 按报价项结算：明细与业务键同时存在，只出现在终态冻结上；平台费非负
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_settlement_fields"
  CHECK (("settlement_key" IS NULL) = ("settlement_items" IS NULL)
     AND ("settlement_key" IS NULL) = ("platform_fee" IS NULL)
     AND ("settlement_key" IS NULL OR "status" <> 'HELD')
     AND ("platform_fee" IS NULL OR "platform_fee" >= 0));

-- 贡献奖励：余额非负；发放为正、冲正为负且指向原流水；流水追加型
ALTER TABLE "developer_reward_accounts" ADD CONSTRAINT "developer_reward_accounts_balance_non_negative"
  CHECK ("balance" >= 0);
ALTER TABLE "developer_reward_ledger" ADD CONSTRAINT "developer_reward_ledger_sign"
  CHECK (("type" = 'GRANT' AND "reward_points" > 0 AND "reversal_of" IS NULL)
      OR ("type" = 'REVERSAL' AND "reward_points" < 0 AND "reversal_of" IS NOT NULL));
ALTER TABLE "developer_reward_ledger" ADD CONSTRAINT "developer_reward_ledger_reversal_of_fkey"
  FOREIGN KEY ("reversal_of") REFERENCES "developer_reward_ledger"("id") ON DELETE RESTRICT;
CREATE TRIGGER "developer_reward_ledger_append_only" BEFORE UPDATE OR DELETE ON "developer_reward_ledger"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
-- 同一报价项只有一条发放：与 business_key 唯一互为保障（UUID 列按值比较，不受大小写影响）
CREATE UNIQUE INDEX "developer_reward_ledger_grant_quote_item_key"
  ON "developer_reward_ledger" ("quote_item_id")
  WHERE "type" = 'GRANT' AND "quote_item_id" IS NOT NULL;
-- 冲正的开发者可见原因只能是预定义原因码；reason 列只保存内部说明，不对开发者返回
ALTER TABLE "developer_reward_ledger" ADD CONSTRAINT "developer_reward_ledger_reason_code"
  CHECK (("type" = 'REVERSAL') = ("reason_code" IS NOT NULL));
