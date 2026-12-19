import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 从当前文件向上查找 database 包根目录（源码在 src/test-utils，构建产物在 dist，层级不同）。 */
function findPackageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, 'prisma.config.ts'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到 @agent-studio/database 包根目录');
    dir = parent;
  }
  return dir;
}

/** 测试库保护：库名必须包含 test，防止误清空开发/生产库。 */
export function assertTestDatabaseUrl(
  url: string | undefined,
  appUrl = process.env.DATABASE_URL,
): string {
  if (!url) throw new Error('DATABASE_URL_TEST 未设置，集成测试需要独立的测试数据库');
  const target = new URL(url);
  const dbName = target.pathname.replace(/^\//, '');
  if (!/_test$/.test(dbName))
    throw new Error(`拒绝在非测试库上运行集成测试：${dbName}（库名必须以 _test 结尾）`);
  if (appUrl) {
    const app = new URL(appUrl);
    if (app.host === target.host && app.pathname === target.pathname) {
      throw new Error('DATABASE_URL_TEST 与 DATABASE_URL 指向同一个库，拒绝运行');
    }
  }
  return url;
}

/** 对指定库执行 prisma migrate deploy。 */
export function migrateDatabase(url: string): void {
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: findPackageRoot(),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
}
