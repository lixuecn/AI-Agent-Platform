-- 15 CR S-02：模板 Run 的总期限属于受理时冻结的执行定义，写入后不可修改（REQ-004.05）
CREATE OR REPLACE FUNCTION workflow_frozen_guard() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.workflow_version_id IS NOT NULL
       AND NEW.workflow_version_id IS DISTINCT FROM OLD.workflow_version_id THEN
      RAISE EXCEPTION 'run workflow version is frozen' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.deadline_at IS NOT NULL AND NEW.deadline_at IS DISTINCT FROM OLD.deadline_at THEN
      RAISE EXCEPTION 'run deadline is frozen' USING ERRCODE = 'check_violation';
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

DROP TRIGGER IF EXISTS runs_workflow_frozen ON "runs";
CREATE TRIGGER runs_workflow_frozen
  BEFORE UPDATE OF workflow_version_id, deadline_at ON "runs"
  FOR EACH ROW EXECUTE FUNCTION workflow_frozen_guard();
