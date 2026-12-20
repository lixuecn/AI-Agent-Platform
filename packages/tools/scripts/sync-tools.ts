import { existsSync } from 'node:fs';
import path from 'node:path';

const USAGE = `用法：pnpm --filter @agent-studio/tools db:sync-tools [--help]

把代码中的内置工具定义同步到数据库 tools 表（不覆盖管理员设置的启用状态）。
读取环境变量 DATABASE_URL（未设置时读取仓库根目录 .env）。

选项：
  -h, --help  显示本帮助，不连接数据库`;

// 先解析参数，再加载配置与连接数据库：帮助请求不产生任何数据库操作（CR）
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length > 0) {
  console.error(`未知参数：${args.join(' ')}\n\n${USAGE}`);
  process.exit(2);
}

// 与 database 种子一致：读取仓库根目录 .env（已存在的环境变量优先）
const envFile = path.resolve(import.meta.dirname, '../../../.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL 未配置');
  process.exit(1);
}
const { syncBuiltinTools } = await import('../src/seed-sync');
const count = await syncBuiltinTools(url);
console.log(`synced ${count} tool definitions`);
