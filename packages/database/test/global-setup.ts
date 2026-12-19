import { rootEnv } from '../../../vitest.env.mjs';
import { assertTestDatabaseUrl, migrateDatabase } from '../src/test-utils/migrate';

export default function setup(): void {
  migrateDatabase(assertTestDatabaseUrl(rootEnv().DATABASE_URL_TEST));
}
