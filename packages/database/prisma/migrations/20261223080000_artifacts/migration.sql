-- CreateEnum
CREATE TYPE "ArtifactScanStatus" AS ENUM ('PENDING', 'CLEAN', 'REJECTED');

-- CreateTable
CREATE TABLE "artifacts" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "node_run_id" UUID NOT NULL,
    "invocation_id" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "source_agent_version_id" UUID NOT NULL,
    "declared_type" TEXT NOT NULL,
    "declared_mime" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source_url" TEXT NOT NULL,
    "scan_status" "ArtifactScanStatus" NOT NULL DEFAULT 'PENDING',
    "storage_key" TEXT,
    "mime_type" TEXT,
    "size" INTEGER,
    "sha256" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "reject_code" TEXT,
    "reject_message" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "ingested_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "artifacts_storage_key_key" ON "artifacts"("storage_key");

-- CreateIndex
CREATE INDEX "artifacts_run_id_scan_status_idx" ON "artifacts"("run_id", "scan_status");

-- CreateIndex
CREATE INDEX "artifacts_node_run_id_idx" ON "artifacts"("node_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "artifacts_invocation_id_ordinal_key" ON "artifacts"("invocation_id", "ordinal");

-- CreateIndex
CREATE INDEX "runs_finished_at_idx" ON "runs"("finished_at");

-- AddForeignKey
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_node_run_id_fkey" FOREIGN KEY ("node_run_id") REFERENCES "node_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "agent_invocations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_source_agent_version_id_fkey" FOREIGN KEY ("source_agent_version_id") REFERENCES "agent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- 14 REQ-001：状态与入库字段一致（CLEAN 必须有存储键、类型、大小、摘要；REJECTED 必须有原因码）
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_state_check" CHECK (
  ("scan_status" <> 'CLEAN' OR ("storage_key" IS NOT NULL AND "mime_type" IS NOT NULL
     AND "size" IS NOT NULL AND "sha256" IS NOT NULL AND "ingested_at" IS NOT NULL))
  AND ("scan_status" <> 'REJECTED' OR "reject_code" IS NOT NULL)
  AND "ordinal" >= 0
);
