-- CreateEnum
CREATE TYPE "CreditHoldStatus" AS ENUM ('HELD', 'SETTLED', 'RELEASED');

-- CreateEnum
CREATE TYPE "CreditLedgerType" AS ENUM ('GRANT_SIGNUP', 'ADMIN_ADJUST', 'HOLD', 'SETTLE', 'RELEASE', 'REVERSAL');

-- CreateEnum
CREATE TYPE "UsageKind" AS ENUM ('LLM', 'IMAGE', 'TOOL');

-- CreateTable
CREATE TABLE "credit_accounts" (
    "user_id" UUID NOT NULL,
    "available" INTEGER NOT NULL DEFAULT 0,
    "held" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "credit_accounts_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "credit_holds" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" "CreditHoldStatus" NOT NULL DEFAULT 'HELD',
    "job_id" UUID,
    "run_id" UUID,
    "business_key" TEXT NOT NULL,
    "consumed" INTEGER,
    "release_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finalized_at" TIMESTAMPTZ(3),

    CONSTRAINT "credit_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_ledger" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "business_key" TEXT NOT NULL,
    "type" "CreditLedgerType" NOT NULL,
    "delta_available" INTEGER NOT NULL,
    "delta_held" INTEGER NOT NULL,
    "hold_id" UUID,
    "job_id" UUID,
    "run_id" UUID,
    "reversal_of" UUID,
    "actor_id" UUID,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_versions" (
    "id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "items" JSONB NOT NULL,
    "effective_from" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "price_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_records" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "hold_id" UUID,
    "job_id" UUID,
    "run_id" UUID,
    "node_run_id" UUID,
    "kind" "UsageKind" NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "units" INTEGER NOT NULL DEFAULT 0,
    "price_version" INTEGER NOT NULL,
    "credits" INTEGER NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "credit_holds_business_key_key" ON "credit_holds"("business_key");

-- CreateIndex
CREATE INDEX "credit_holds_user_id_status_idx" ON "credit_holds"("user_id", "status");

-- CreateIndex
CREATE INDEX "credit_holds_job_id_idx" ON "credit_holds"("job_id");

-- CreateIndex
CREATE UNIQUE INDEX "credit_ledger_business_key_key" ON "credit_ledger"("business_key");

-- CreateIndex
CREATE UNIQUE INDEX "credit_ledger_reversal_of_key" ON "credit_ledger"("reversal_of");

-- CreateIndex
CREATE INDEX "credit_ledger_user_id_created_at_idx" ON "credit_ledger"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "credit_ledger_hold_id_idx" ON "credit_ledger"("hold_id");

-- CreateIndex
CREATE UNIQUE INDEX "price_versions_version_key" ON "price_versions"("version");

-- CreateIndex
CREATE UNIQUE INDEX "usage_records_idempotency_key_key" ON "usage_records"("idempotency_key");

-- CreateIndex
CREATE INDEX "usage_records_hold_id_idx" ON "usage_records"("hold_id");

-- CreateIndex
CREATE INDEX "usage_records_user_id_created_at_idx" ON "usage_records"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ───── 03 DES-001 手写约束：Prisma 无法声明式表达 ─────

-- 余额非负；冻结金额为正；消耗不超过冻结额；终态必须带消耗与完成时间
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_non_negative" CHECK ("available" >= 0 AND "held" >= 0);
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_consumed_range" CHECK ("consumed" IS NULL OR ("consumed" >= 0 AND "consumed" <= "amount"));
ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_final_state" CHECK (("status" = 'HELD') = ("finalized_at" IS NULL));
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_non_negative" CHECK ("credits" >= 0 AND "input_tokens" >= 0 AND "output_tokens" >= 0 AND "units" >= 0);

-- 不可变表：流水禁止 UPDATE/DELETE，价格版本禁止 UPDATE/DELETE（只能新建版本）
CREATE FUNCTION "forbid_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "credit_ledger_append_only" BEFORE UPDATE OR DELETE ON "credit_ledger"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
CREATE TRIGGER "price_versions_immutable" BEFORE UPDATE OR DELETE ON "price_versions"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
