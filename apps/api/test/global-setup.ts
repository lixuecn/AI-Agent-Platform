import { assertTestDatabaseUrl, migrateDatabase } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';

export default function setup(): void {
  migrateDatabase(assertTestDatabaseUrl(rootEnv().DATABASE_URL_TEST));
}
