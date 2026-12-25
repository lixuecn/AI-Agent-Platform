import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * 解析本地存储根目录。
 *
 * 绝对路径原样使用。相对路径按 pnpm 工作区根目录（含 pnpm-workspace.yaml 的最近上级目录）解析，
 * 不按进程当前目录：`pnpm dev` 让 api、worker 各自以包目录为 cwd 启动，按 cwd 解析会让 Worker
 * 写入、API 读取不同的目录（产物下载 410 ARTIFACT_GONE，附件也读不到）。
 * 找不到工作区（如部署镜像）时退回按 cwd 解析；生产配置使用绝对路径。
 */
export function resolveLocalStorageDir(dir: string, cwd: string = process.cwd()): string {
  if (path.isAbsolute(dir)) return path.normalize(dir);
  return path.resolve(findWorkspaceRoot(cwd) ?? cwd, dir);
}

function findWorkspaceRoot(from: string): string | null {
  let current = path.resolve(from);
  for (;;) {
    if (existsSync(path.join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
