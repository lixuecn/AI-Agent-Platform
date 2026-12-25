import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStorageDriver, resolveLocalStorageDir } from '../src';

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

/** 模拟 monorepo：pnpm dev 让 api、worker 各自以包目录为 cwd 启动。 */
describe('本地存储目录解析（相对路径按工作区根目录）', () => {
  let root: string;
  let apiDir: string;
  let workerDir: string;
  let outside: string;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ws-')));
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    apiDir = path.join(root, 'apps/api');
    workerDir = path.join(root, 'apps/worker');
    await mkdir(apiDir, { recursive: true });
    await mkdir(workerDir, { recursive: true });
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'no-ws-')));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('api 与 worker 从各自包目录启动时，相对路径解析到同一个工作区目录', () => {
    const expected = path.join(root, 'storage-data');
    expect(resolveLocalStorageDir('./storage-data', apiDir)).toBe(expected);
    expect(resolveLocalStorageDir('./storage-data', workerDir)).toBe(expected);
    expect(resolveLocalStorageDir('storage-data', root)).toBe(expected);
  });

  it('绝对路径原样使用', () => {
    expect(resolveLocalStorageDir('/data', apiDir)).toBe('/data');
  });

  it('不在工作区内（如部署镜像）时按启动目录解析', () => {
    expect(resolveLocalStorageDir('./files', outside)).toBe(path.join(outside, 'files'));
  });

  it('Worker 写入的产物，API 能用同一配置读到', async () => {
    const env = { STORAGE_DRIVER: 'local' as const, STORAGE_LOCAL_DIR: './storage-data' };
    const key = 'artifacts/2026/12/image.png';
    await createStorageDriver(env, workerDir).put(key, Buffer.from('png-bytes'));
    // 文件必须落在工作区根目录下，而不是任一进程的启动目录
    await expect(access(path.join(root, 'storage-data', key))).resolves.toBeUndefined();
    const api = createStorageDriver(env, apiDir);
    expect(await api.exists(key)).toBe(true);
    expect(await readAll(await api.get(key))).toBe('png-bytes');
  });
});
