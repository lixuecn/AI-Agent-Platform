-- AlterTable
ALTER TABLE "quotes" ADD COLUMN     "workflow_version_id" UUID;

-- AddForeignKey
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_workflow_version_id_fkey" FOREIGN KEY ("workflow_version_id") REFERENCES "workflow_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
