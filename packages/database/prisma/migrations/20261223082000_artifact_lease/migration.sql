-- 14 CR I-06：产物下载前原子领取（次数 + 有效期），重复投递、并发消费时总下载次数不超过 3
ALTER TABLE "artifacts" ADD COLUMN "lease_until" TIMESTAMPTZ(3);
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_attempts_check" CHECK ("attempts" BETWEEN 0 AND 3);

-- 14 CR I-05：保留清理的数据库兜底同样保护未完成任务的当前 Run（待验收、争议中等）
CREATE OR REPLACE FUNCTION "run_events_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('app.run_events_retention', true) = 'on'
     AND EXISTS (
       SELECT 1 FROM "runs" r JOIN "jobs" j ON j."id" = r."job_id"
       WHERE r."id" = OLD."run_id"
         AND r."status" IN ('SUCCEEDED', 'FAILED', 'CANCELLED')
         AND r."finished_at" < clock_timestamp() - interval '30 days'
         AND (j."current_run_id" IS DISTINCT FROM r."id"
              OR j."status" IN ('COMPLETED', 'FAILED', 'CANCELLED')))
  THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'run_events is append-only (% not allowed)', TG_OP USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;
