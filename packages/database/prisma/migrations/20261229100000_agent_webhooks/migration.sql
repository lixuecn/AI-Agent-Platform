-- 20 Agent 签名回调：回调签名密钥、回调 Inbox、流式片段计数
-- CreateEnum
CREATE TYPE "WebhookEventStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'IGNORED', 'CONFLICT');

-- AlterTable
ALTER TABLE "agent_invocations" ADD COLUMN     "delta_seq" INTEGER;

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "delta_bytes" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "agent_webhook_secrets" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "ciphertext" BYTEA,
    "iv" BYTEA,
    "auth_tag" BYTEA,
    "wrapped_key" BYTEA,
    "key_version" INTEGER NOT NULL,
    "masked_tail" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "valid_until" TIMESTAMPTZ(3),
    "destroyed_at" TIMESTAMPTZ(3),

    CONSTRAINT "agent_webhook_secrets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "event_id" TEXT NOT NULL,
    "invocation_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "payload_digest" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "delta_bytes" INTEGER NOT NULL DEFAULT 0,
    "status" "WebhookEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "note" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_webhook_secrets_agent_id_version_key" ON "agent_webhook_secrets"("agent_id", "version");

-- CreateIndex
CREATE INDEX "webhook_events_invocation_id_status_seq_idx" ON "webhook_events"("invocation_id", "status", "seq");

-- CreateIndex
CREATE INDEX "webhook_events_received_at_idx" ON "webhook_events"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_agent_id_event_id_key" ON "webhook_events"("agent_id", "event_id");

-- AddForeignKey
ALTER TABLE "agent_webhook_secrets" ADD CONSTRAINT "agent_webhook_secrets_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- 每个 Agent 最多一把当前密钥（valid_until 为空且未销毁）
CREATE UNIQUE INDEX "agent_webhook_secrets_current_key" ON "agent_webhook_secrets"("agent_id")
  WHERE "valid_until" IS NULL AND "destroyed_at" IS NULL;
-- 销毁时同时清空密文与包装密钥（加密粉碎）
ALTER TABLE "agent_webhook_secrets" ADD CONSTRAINT "agent_webhook_secrets_destroyed_check"
  CHECK ("destroyed_at" IS NULL OR ("ciphertext" IS NULL AND "iv" IS NULL AND "auth_tag" IS NULL AND "wrapped_key" IS NULL));
ALTER TABLE "runs" ADD CONSTRAINT "runs_delta_bytes_check" CHECK ("delta_bytes" >= 0);
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_seq_check" CHECK ("seq" >= 0 AND "delta_bytes" >= 0);
