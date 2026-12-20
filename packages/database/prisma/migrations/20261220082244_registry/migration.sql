-- CreateEnum
CREATE TYPE "AgentStatus" AS ENUM ('DRAFT', 'VERIFYING', 'IN_REVIEW', 'REJECTED', 'PUBLISHED', 'PAUSED', 'DISABLED');

-- CreateEnum
CREATE TYPE "AgentDraftStatus" AS ENUM ('CLEAN', 'EDITING', 'VERIFYING', 'IN_REVIEW', 'REJECTED');

-- CreateEnum
CREATE TYPE "AgentVisibility" AS ENUM ('PRIVATE', 'PUBLIC');

-- CreateEnum
CREATE TYPE "AgentVersionStatus" AS ENUM ('ACTIVE', 'SUPERSEDED');

-- CreateTable
CREATE TABLE "capabilities" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "capabilities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agents" (
    "id" UUID NOT NULL,
    "developer_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "status" "AgentStatus" NOT NULL DEFAULT 'DRAFT',
    "draft_status" "AgentDraftStatus" NOT NULL DEFAULT 'EDITING',
    "visibility" "AgentVisibility",
    "current_version_id" UUID,
    "draft" JSONB NOT NULL,
    "draft_revision" INTEGER NOT NULL DEFAULT 1,
    "endpoint_changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "review_note" TEXT,
    "submitted_at" TIMESTAMPTZ(3),
    "paused_at" TIMESTAMPTZ(3),
    "disabled_at" TIMESTAMPTZ(3),
    "disabled_reason" TEXT,
    "disabled_from_status" "AgentStatus",
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_versions" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "protocol_version" TEXT NOT NULL,
    "execution_mode" TEXT NOT NULL,
    "visibility" "AgentVisibility" NOT NULL,
    "price_mode" TEXT NOT NULL,
    "price_credits" INTEGER NOT NULL,
    "price_version_id" TEXT,
    "limits" JSONB NOT NULL,
    "data_policy" TEXT NOT NULL,
    "credential_ref" TEXT,
    "status" "AgentVersionStatus" NOT NULL DEFAULT 'ACTIVE',
    "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_by" UUID,

    CONSTRAINT "agent_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_endpoints" (
    "id" UUID NOT NULL,
    "agent_version_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "execute_url" TEXT NOT NULL,
    "health_url" TEXT NOT NULL,
    "status_url_template" TEXT,
    "cancel_url_template" TEXT,
    "host" TEXT NOT NULL,
    "verified_at" TIMESTAMPTZ(3),

    CONSTRAINT "agent_endpoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_capabilities" (
    "agent_version_id" UUID NOT NULL,
    "capability_id" TEXT NOT NULL,
    "input_schema" JSONB NOT NULL,
    "output_schema" JSONB NOT NULL,

    CONSTRAINT "agent_capabilities_pkey" PRIMARY KEY ("agent_version_id","capability_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agents_current_version_id_key" ON "agents"("current_version_id");

-- CreateIndex
CREATE INDEX "agents_developer_id_updated_at_idx" ON "agents"("developer_id", "updated_at");

-- CreateIndex
CREATE INDEX "agents_status_visibility_idx" ON "agents"("status", "visibility");

-- CreateIndex
CREATE INDEX "agents_draft_status_submitted_at_idx" ON "agents"("draft_status", "submitted_at");

-- CreateIndex
CREATE INDEX "agent_versions_agent_id_status_idx" ON "agent_versions"("agent_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "agent_versions_agent_id_version_key" ON "agent_versions"("agent_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "agent_endpoints_agent_version_id_key" ON "agent_endpoints"("agent_version_id");

-- CreateIndex
CREATE INDEX "agent_endpoints_host_idx" ON "agent_endpoints"("host");

-- CreateIndex
CREATE INDEX "agent_capabilities_capability_id_idx" ON "agent_capabilities"("capability_id");

-- AddForeignKey
ALTER TABLE "agents" ADD CONSTRAINT "agents_developer_id_fkey" FOREIGN KEY ("developer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agents" ADD CONSTRAINT "agents_current_version_id_fkey" FOREIGN KEY ("current_version_id") REFERENCES "agent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_endpoints" ADD CONSTRAINT "agent_endpoints_agent_version_id_fkey" FOREIGN KEY ("agent_version_id") REFERENCES "agent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_capabilities" ADD CONSTRAINT "agent_capabilities_agent_version_id_fkey" FOREIGN KEY ("agent_version_id") REFERENCES "agent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_capabilities" ADD CONSTRAINT "agent_capabilities_capability_id_fkey" FOREIGN KEY ("capability_id") REFERENCES "capabilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 07 REQ-004：发布版本不可变。只允许把 status 从 ACTIVE 改为 SUPERSEDED，其他列一律禁止修改；禁止删除。
CREATE FUNCTION "agent_versions_frozen"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'agent_versions is immutable: DELETE is not allowed' USING ERRCODE = 'P0001';
  END IF;
  IF (NEW."id", NEW."agent_id", NEW."version", NEW."snapshot", NEW."protocol_version", NEW."execution_mode",
      NEW."visibility", NEW."price_mode", NEW."price_credits", NEW."price_version_id", NEW."limits",
      NEW."data_policy", NEW."credential_ref", NEW."published_at", NEW."published_by")
     IS DISTINCT FROM
     (OLD."id", OLD."agent_id", OLD."version", OLD."snapshot", OLD."protocol_version", OLD."execution_mode",
      OLD."visibility", OLD."price_mode", OLD."price_credits", OLD."price_version_id", OLD."limits",
      OLD."data_policy", OLD."credential_ref", OLD."published_at", OLD."published_by") THEN
    RAISE EXCEPTION 'agent_versions is immutable: frozen columns cannot change' USING ERRCODE = 'P0001';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status"
     AND NOT (OLD."status" = 'ACTIVE' AND NEW."status" = 'SUPERSEDED') THEN
    RAISE EXCEPTION 'agent_versions status can only change from ACTIVE to SUPERSEDED' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "agent_versions_immutable" BEFORE UPDATE OR DELETE ON "agent_versions"
  FOR EACH ROW EXECUTE FUNCTION "agent_versions_frozen"();
CREATE TRIGGER "agent_endpoints_immutable" BEFORE UPDATE OR DELETE ON "agent_endpoints"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
CREATE TRIGGER "agent_capabilities_immutable" BEFORE UPDATE OR DELETE ON "agent_capabilities"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();

-- 每个 Agent 最多一个 ACTIVE 版本
CREATE UNIQUE INDEX "agent_versions_one_active" ON "agent_versions"("agent_id") WHERE "status" = 'ACTIVE';

ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_version_positive" CHECK ("version" >= 1);
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_price_non_negative" CHECK ("price_credits" >= 0);
ALTER TABLE "agents" ADD CONSTRAINT "agents_draft_revision_positive" CHECK ("draft_revision" >= 1);
-- 已发布（含暂停）的 Agent 必须有当前版本
ALTER TABLE "agents" ADD CONSTRAINT "agents_published_has_version"
  CHECK ("status" NOT IN ('PUBLISHED', 'PAUSED') OR "current_version_id" IS NOT NULL);
-- 禁用状态必须记录原因与禁用前状态
ALTER TABLE "agents" ADD CONSTRAINT "agents_disabled_fields"
  CHECK (("status" = 'DISABLED') = ("disabled_from_status" IS NOT NULL));
