// Playwright 先启动 webServer 再执行 globalSetup。空库必须先迁移，API 启动会同步工具。
import { assertTestDatabaseUrl, migrateDatabase } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
const env = rootEnv();
migrateDatabase(assertTestDatabaseUrl(env.DATABASE_URL_TEST, env.DATABASE_URL));
