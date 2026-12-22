-- 16 CR I-04：16 之前已进入待验收的任务没有 reviewing_at，提醒与超期扫描（reviewing_at <= 截止时间）永远选不中。
-- 按当前 Run 的结束时间回填；Run 没有结束时间时用任务的最后更新时间兜底。幂等：只处理仍为空的行。
UPDATE "jobs" j
SET "reviewing_at" = COALESCE(r."finished_at", j."updated_at")
FROM "runs" r
WHERE j."status" = 'REVIEWING'
  AND j."reviewing_at" IS NULL
  AND r."id" = j."current_run_id";

UPDATE "jobs"
SET "reviewing_at" = "updated_at"
WHERE "status" = 'REVIEWING' AND "reviewing_at" IS NULL;
