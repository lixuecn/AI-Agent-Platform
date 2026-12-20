-- 02 REQ-001：注册默认只授予 USER，开发者身份需申请审核获得（PRD §2，见 06）。
ALTER TABLE "users" ALTER COLUMN "roles" SET DEFAULT ARRAY['USER']::"Role"[];

-- 存量用户移除注册时自动获得的 DEVELOPER（此时尚无开发者申请与 Agent 数据）；幂等。
UPDATE "users" SET "roles" = array_remove("roles", 'DEVELOPER'::"Role"), "updated_at" = CURRENT_TIMESTAMP
WHERE 'DEVELOPER'::"Role" = ANY("roles");
