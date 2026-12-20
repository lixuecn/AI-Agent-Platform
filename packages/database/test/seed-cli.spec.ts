import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** 04 重开 #1：帮助与未知参数在连接数据库之前处理，不产生任何写入。 */
const root = path.resolve(import.meta.dirname, '../../..');
// 不可达的数据库：一旦脚本尝试连接就会失败退出，退出码 0 即证明没有连接
const env = { ...process.env, DATABASE_URL: 'postgresql://127.0.0.1:1/none' };
const tsx = path.join(root, 'packages/database/node_modules/.bin/tsx');

const cases: [string, string, string[]][] = [
  ['根 db:seed', process.execPath, [path.join(root, 'scripts/db-seed.mjs')]],
  ['database db:seed', tsx, [path.join(root, 'packages/database/prisma/seed.ts')]],
  ['tools db:sync-tools', tsx, [path.join(root, 'packages/tools/scripts/sync-tools.ts')]],
];

describe.each(cases)('%s 命令行参数', (_name, cmd, base) => {
  const run = (...args: string[]) =>
    spawnSync(cmd, [...base, ...args], { env, encoding: 'utf8', timeout: 30_000 });

  it.each(['--help', '-h'])('%s 打印用法并以 0 退出，不连接数据库', (flag) => {
    const r = run(flag);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('用法');
    expect(r.stdout + r.stderr).not.toMatch(/seed done|synced|ECONNREFUSED/);
  });

  it('未知参数以 2 退出，不连接数据库', () => {
    const r = run('--bogus');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('未知参数');
    expect(r.stdout + r.stderr).not.toMatch(/seed done|synced|ECONNREFUSED/);
  });
});
