-- 06 CR：审核必须绑定申请版本，驳回后重新提交会产生新版本，旧审核请求返回 409
ALTER TABLE "developer_profiles" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;

-- 06 CR：数据库 lower() 的大小写规则取决于库的语言环境，与应用生成的 key 可能不一致，
-- 会让合法的非 ASCII 显示名触发 CHECK 失败；改为只由应用生成 key，数据库只负责唯一。
ALTER TABLE "developer_profiles" DROP CONSTRAINT IF EXISTS "developer_profiles_display_name_key_check";
