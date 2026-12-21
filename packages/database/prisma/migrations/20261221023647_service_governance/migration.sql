-- CreateEnum
CREATE TYPE "AgentHealth" AS ENUM ('UNKNOWN', 'HEALTHY', 'DEGRADED', 'OFFLINE');

-- CreateEnum
CREATE TYPE "ServiceLeaseStatus" AS ENUM ('ACTIVE', 'RELEASED', 'EXPIRED_PENDING_RECONCILE');

-- CreateTable
CREATE TABLE "agent_health_states" (
    "agent_id" UUID NOT NULL,
    "status" "AgentHealth" NOT NULL DEFAULT 'UNKNOWN',
    "agent_version_id" UUID,
    "reason" TEXT,
    "changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_probe_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_health_states_pkey" PRIMARY KEY ("agent_id")
);

-- CreateTable
CREATE TABLE "agent_health_checks" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "agent_version_id" UUID NOT NULL,
    "observed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ok" BOOLEAN NOT NULL,
    "status" "AgentHealth" NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "reason" TEXT,

    CONSTRAINT "agent_health_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_leases" (
    "id" UUID NOT NULL,
    "invocation_id" TEXT NOT NULL,
    "agent_id" UUID NOT NULL,
    "agent_version_id" UUID,
    "fencing_token" BIGINT NOT NULL,
    "status" "ServiceLeaseStatus" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "acquired_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "released_at" TIMESTAMPTZ(3),

    CONSTRAINT "service_leases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "agent_health_states_next_probe_at_idx" ON "agent_health_states"("next_probe_at");

-- CreateIndex
CREATE INDEX "agent_health_checks_agent_id_observed_at_idx" ON "agent_health_checks"("agent_id", "observed_at");

-- CreateIndex
CREATE INDEX "agent_health_checks_observed_at_idx" ON "agent_health_checks"("observed_at");

-- CreateIndex
CREATE UNIQUE INDEX "service_leases_invocation_id_key" ON "service_leases"("invocation_id");

-- CreateIndex
CREATE INDEX "service_leases_agent_id_status_idx" ON "service_leases"("agent_id", "status");

-- CreateIndex
CREATE INDEX "service_leases_status_expires_at_idx" ON "service_leases"("status", "expires_at");

-- AddForeignKey
ALTER TABLE "agent_health_states" ADD CONSTRAINT "agent_health_states_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_health_checks" ADD CONSTRAINT "agent_health_checks_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 10 DES-002：全局单调递增的 fencing token（不随 Redis 丢失回退；TRUNCATE ... RESTART IDENTITY 不会重置它）
CREATE SEQUENCE "service_lease_fence_seq" AS BIGINT START WITH 1;
