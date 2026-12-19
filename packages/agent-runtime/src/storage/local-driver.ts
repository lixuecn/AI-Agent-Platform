import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StorageDriver, StorageObjectMeta } from '@agent-studio/contracts';
import { assertSafeKey, StorageError } from './keys';

/** 只有“确实不存在”才算缺失；权限、磁盘等错误按存储不可用处理。 */
function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export class LocalStorageDriver implements StorageDriver {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = path.resolve(rootDir);
  }

  private resolve(key: string): string {
    assertSafeKey(key);
    const full = path.resolve(this.root, key);
    if (full !== this.root && !full.startsWith(this.root + path.sep)) {
      throw new StorageError('INVALID_KEY', 'storage key escapes root');
    }
    return full;
  }

  async put(key: string, body: Readable | Buffer, _meta?: StorageObjectMeta): Promise<void> {
    const file = this.resolve(key);
    // 先写同目录临时文件，成功后原子改名：写入失败不会破坏已有对象，也不会暴露半截内容
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await mkdir(path.dirname(file), { recursive: true });
      const source = Buffer.isBuffer(body) ? Readable.from([body]) : body;
      await pipeline(source, createWriteStream(tmp));
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw new StorageError('STORAGE_UNAVAILABLE', 'failed to write object', { cause: err });
    }
  }

  async get(key: string): Promise<Readable> {
    const file = this.resolve(key);
    if (!(await this.exists(key))) throw new StorageError('NOT_FOUND', 'object not found');
    return createReadStream(file);
  }

  async delete(key: string): Promise<void> {
    const file = this.resolve(key);
    try {
      await rm(file, { force: true });
    } catch (err) {
      throw new StorageError('STORAGE_UNAVAILABLE', 'failed to delete object', { cause: err });
    }
  }

  async exists(key: string): Promise<boolean> {
    const file = this.resolve(key);
    try {
      return (await stat(file)).isFile();
    } catch (err) {
      if (isMissing(err)) return false;
      throw new StorageError('STORAGE_UNAVAILABLE', 'failed to stat object', { cause: err });
    }
  }
}
