-- 07 CR 修复：审核轮次、版本封存、禁止版本空操作更新

-- 审核轮次：每次提交审核加 1，批准/驳回必须匹配当前轮次
ALTER TABLE "agents" ADD COLUMN "review_round" INTEGER NOT NULL DEFAULT 0;
-- 回填：已提交过审核的记录（含审核中、已驳回）至少为第 1 轮，否则升级后审核中的草稿无法批准或驳回
UPDATE "agents" SET "review_round" = 1 WHERE "submitted_at" IS NOT NULL;
ALTER TABLE "agents" ADD CONSTRAINT "agents_review_round_non_negative" CHECK ("review_round" >= 0);
-- 审核中的草稿必须有有效轮次
ALTER TABLE "agents" ADD CONSTRAINT "agents_in_review_has_round"
  CHECK ("draft_status" <> 'IN_REVIEW' OR "review_round" >= 1);

-- 版本行的 UPDATE 只允许 ACTIVE → SUPERSEDED 这一种（含空操作在内的其他更新一律拒绝），
-- 保证版本行的 xmin 只可能是创建它或把它标为 SUPERSEDED 的事务。
CREATE OR REPLACE FUNCTION "agent_versions_frozen"() RETURNS trigger AS $$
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
  IF NOT (OLD."status" = 'ACTIVE' AND NEW."status" = 'SUPERSEDED') THEN
    RAISE EXCEPTION 'agent_versions status can only change from ACTIVE to SUPERSEDED' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 版本封存：Endpoint 与能力关联只能在创建该版本的同一事务中写入，之后不能追加。
CREATE FUNCTION "agent_version_children_sealed"() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "agent_versions" v
    WHERE v."id" = NEW."agent_version_id"
      AND v."status" = 'ACTIVE'
      AND v.xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION '% can only be inserted in the transaction that creates the version', TG_TABLE_NAME
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "agent_endpoints_sealed" BEFORE INSERT ON "agent_endpoints"
  FOR EACH ROW EXECUTE FUNCTION "agent_version_children_sealed"();
CREATE TRIGGER "agent_capabilities_sealed" BEFORE INSERT ON "agent_capabilities"
  FOR EACH ROW EXECUTE FUNCTION "agent_version_children_sealed"();
