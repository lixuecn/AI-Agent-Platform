-- 14 REQ-006：运行事件保留 30 天。事件仍禁止修改；删除只在清理事务内（SET LOCAL app.run_events_retention = 'on'）放行，
-- 且只能删除终态（SUCCEEDED / FAILED / CANCELLED）超过 30 天的 Run 的事件（应用层条件之外的兜底）。
CREATE FUNCTION "run_events_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('app.run_events_retention', true) = 'on'
     AND EXISTS (
       SELECT 1 FROM "runs" r
       WHERE r."id" = OLD."run_id"
         AND r."status" IN ('SUCCEEDED', 'FAILED', 'CANCELLED')
         AND r."finished_at" < clock_timestamp() - interval '30 days')
  THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'run_events is append-only (% not allowed)', TG_OP USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER "run_events_append_only" ON "run_events";
CREATE TRIGGER "run_events_append_only" BEFORE UPDATE OR DELETE ON "run_events"
  FOR EACH ROW EXECUTE FUNCTION "run_events_guard"();
