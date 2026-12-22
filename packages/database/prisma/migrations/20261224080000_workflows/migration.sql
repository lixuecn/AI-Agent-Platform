-- AlterEnum
ALTER TYPE "JobMode" ADD VALUE 'TEMPLATE';

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "deadline_at" TIMESTAMPTZ(3),
ADD COLUMN     "workflow_version_id" UUID;

-- AlterTable
ALTER TABLE "node_runs" ADD COLUMN     "definition" JSONB,
ADD COLUMN     "input" JSONB,
ADD COLUMN     "input_artifacts" JSONB;

-- CreateTable
CREATE TABLE "workflows" (
    "id" UUID NOT NULL,
    "key" TEXT,
    "owner_id" UUID,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "builtin" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workflows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_versions" (
    "id" UUID NOT NULL,
    "workflow_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "workflows_key_key" ON "workflows"("key");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_versions_workflow_id_version_key" ON "workflow_versions"("workflow_id", "version");

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_workflow_version_id_fkey" FOREIGN KEY ("workflow_version_id") REFERENCES "workflow_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- 15 REQ-002.01：工作流版本不可修改（被 Run 引用的版本由外键 Restrict 禁止删除）
CREATE OR REPLACE FUNCTION workflow_versions_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'workflow_versions are immutable' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER workflow_versions_no_update
  BEFORE UPDATE ON "workflow_versions"
  FOR EACH ROW EXECUTE FUNCTION workflow_versions_immutable();

-- 15 REQ-003（AT-21）：冻结的执行定义一旦写入不可修改：Run 引用的工作流版本、节点执行定义与输入
CREATE OR REPLACE FUNCTION workflow_frozen_guard() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.workflow_version_id IS NOT NULL
       AND NEW.workflow_version_id IS DISTINCT FROM OLD.workflow_version_id THEN
      RAISE EXCEPTION 'run workflow version is frozen' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF (OLD.definition IS NOT NULL AND NEW.definition IS DISTINCT FROM OLD.definition)
       OR (OLD.input IS NOT NULL AND NEW.input IS DISTINCT FROM OLD.input)
       OR (OLD.input_artifacts IS NOT NULL AND NEW.input_artifacts IS DISTINCT FROM OLD.input_artifacts) THEN
      RAISE EXCEPTION 'node run definition is frozen' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER runs_workflow_frozen
  BEFORE UPDATE OF workflow_version_id ON "runs"
  FOR EACH ROW EXECUTE FUNCTION workflow_frozen_guard();

CREATE TRIGGER node_runs_definition_frozen
  BEFORE UPDATE OF definition, input, input_artifacts ON "node_runs"
  FOR EACH ROW EXECUTE FUNCTION workflow_frozen_guard();
