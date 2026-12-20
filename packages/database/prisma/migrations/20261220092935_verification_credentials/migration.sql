/*
  Warnings:

  - You are about to drop the column `endpoint_changed_at` on the `agents` table. All the data in the column will be lost.

*/
-- CreateEnum
CREATE TYPE "HostVerificationMethod" AS ENUM ('DNS', 'HTTP');

-- CreateEnum
CREATE TYPE "HostVerificationStatus" AS ENUM ('PENDING', 'VERIFIED');

-- CreateEnum
CREATE TYPE "AgentCredentialStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- AlterTable
ALTER TABLE "agents" DROP COLUMN "endpoint_changed_at";

-- CreateTable
CREATE TABLE "host_verifications" (
    "id" UUID NOT NULL,
    "developer_id" UUID NOT NULL,
    "agent_id" UUID,
    "host" TEXT NOT NULL,
    "method" "HostVerificationMethod" NOT NULL,
    "challenge_value" TEXT NOT NULL,
    "status" "HostVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "verified_at" TIMESTAMPTZ(3),
    "valid_until" TIMESTAMPTZ(3),
    "evidence" JSONB,
    "last_checked_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "host_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_credentials" (
    "id" UUID NOT NULL,
    "developer_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "auth_type" TEXT NOT NULL DEFAULT 'bearer',
    "status" "AgentCredentialStatus" NOT NULL DEFAULT 'ACTIVE',
    "current_version" INTEGER NOT NULL DEFAULT 0,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "masked_tail" TEXT,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_credential_versions" (
    "id" UUID NOT NULL,
    "credential_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "ciphertext" BYTEA,
    "iv" BYTEA,
    "auth_tag" BYTEA,
    "wrapped_key" BYTEA,
    "key_version" INTEGER NOT NULL,
    "host" TEXT NOT NULL,
    "masked_tail" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "destroyed_at" TIMESTAMPTZ(3),

    CONSTRAINT "agent_credential_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "host_verifications_developer_id_host_status_idx" ON "host_verifications"("developer_id", "host", "status");

-- CreateIndex
CREATE INDEX "host_verifications_host_status_idx" ON "host_verifications"("host", "status");

-- CreateIndex
CREATE UNIQUE INDEX "agent_credentials_agent_id_key" ON "agent_credentials"("agent_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_credential_versions_credential_id_version_key" ON "agent_credential_versions"("credential_id", "version");

-- AddForeignKey
ALTER TABLE "host_verifications" ADD CONSTRAINT "host_verifications_developer_id_fkey" FOREIGN KEY ("developer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_credentials" ADD CONSTRAINT "agent_credentials_developer_id_fkey" FOREIGN KEY ("developer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_credentials" ADD CONSTRAINT "agent_credentials_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_credential_versions" ADD CONSTRAINT "agent_credential_versions_credential_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "agent_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 08 约束 ---------------------------------------------------------------

-- 验证通过必须记录时间与复用期限
ALTER TABLE "host_verifications" ADD CONSTRAINT "host_verifications_verified_fields"
  CHECK ("status" <> 'VERIFIED' OR ("verified_at" IS NOT NULL AND "valid_until" IS NOT NULL));
-- 撤销必须记录时间
ALTER TABLE "agent_credentials" ADD CONSTRAINT "agent_credentials_revoked_fields"
  CHECK (("status" = 'REVOKED') = ("revoked_at" IS NOT NULL));

-- 密文版本：未销毁时密钥材料齐全，销毁后全部为空
ALTER TABLE "agent_credential_versions" ADD CONSTRAINT "agent_credential_versions_material"
  CHECK (
    ("destroyed_at" IS NULL AND "ciphertext" IS NOT NULL AND "iv" IS NOT NULL
      AND "auth_tag" IS NOT NULL AND "wrapped_key" IS NOT NULL)
    OR
    ("destroyed_at" IS NOT NULL AND "ciphertext" IS NULL AND "iv" IS NULL
      AND "auth_tag" IS NULL AND "wrapped_key" IS NULL)
  );
-- 每个凭据在每个主机上最多一个可解密版本
CREATE UNIQUE INDEX "agent_credential_versions_one_live"
  ON "agent_credential_versions"("credential_id", "host") WHERE "destroyed_at" IS NULL;

-- 密文版本只允许“销毁”这一种更新（不能改写或恢复密文），禁止删除
CREATE FUNCTION "agent_credential_versions_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'agent_credential_versions cannot be deleted' USING ERRCODE = 'P0001';
  END IF;
  IF OLD."destroyed_at" IS NOT NULL
     OR NEW."destroyed_at" IS NULL
     OR (NEW."id", NEW."credential_id", NEW."version", NEW."key_version", NEW."host", NEW."masked_tail", NEW."created_at")
        IS DISTINCT FROM
        (OLD."id", OLD."credential_id", OLD."version", OLD."key_version", OLD."host", OLD."masked_tail", OLD."created_at") THEN
    RAISE EXCEPTION 'agent_credential_versions can only be destroyed once' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "agent_credential_versions_guard" BEFORE UPDATE OR DELETE ON "agent_credential_versions"
  FOR EACH ROW EXECUTE FUNCTION "agent_credential_versions_guard"();
