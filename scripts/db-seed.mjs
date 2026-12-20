#!/usr/bin/env node
// 根 db:seed：先执行数据库种子，再同步内置工具定义（04 DES-004）。
// 参数在这里统一解析：pnpm 会把参数只追加给最后一条命令，帮助请求不能让前一步写库（CR）。
import { spawnSync } from 'node:child_process';

const USAGE = `用法：pnpm db:seed [--help]

依次执行：
  1. 数据库种子（packages/database：元数据、示例价格版本，幂等）
  2. 内置工具定义同步（packages/tools：tools 表，幂等）

选项：
  -h, --help  显示本帮助，不连接数据库`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length > 0) {
  console.error(`未知参数：${args.join(' ')}\n\n${USAGE}`);
  process.exit(2);
}

for (const pkg of ['@agent-studio/database db:seed', '@agent-studio/tools db:sync-tools']) {
  const [name, script] = pkg.split(' ');
  const r = spawnSync('pnpm', ['--filter', name, script], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
