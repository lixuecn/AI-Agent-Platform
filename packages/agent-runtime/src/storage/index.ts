import type { StorageDriver } from '@agent-studio/contracts';
import { LocalStorageDriver } from './local-driver';
import { resolveLocalStorageDir } from './local-dir';
import { S3StorageDriver } from './s3-driver';

export * from './keys';
export { resolveLocalStorageDir } from './local-dir';
export { LocalStorageDriver } from './local-driver';
export { S3StorageDriver, type S3DriverConfig } from './s3-driver';

export interface StorageEnv {
  STORAGE_DRIVER: 'local' | 's3';
  STORAGE_LOCAL_DIR?: string;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
}

/** `cwd` 仅供测试模拟不同的启动目录；相对的 STORAGE_LOCAL_DIR 按工作区根目录解析（见 resolveLocalStorageDir）。 */
export function createStorageDriver(env: StorageEnv, cwd?: string): StorageDriver {
  if (env.STORAGE_DRIVER === 's3') {
    const { S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = env;
    if (!S3_REGION || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
      throw new Error(
        'S3 storage requires S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY',
      );
    }
    return new S3StorageDriver({
      endpoint: env.S3_ENDPOINT,
      region: S3_REGION,
      bucket: S3_BUCKET,
      accessKeyId: S3_ACCESS_KEY_ID,
      secretAccessKey: S3_SECRET_ACCESS_KEY,
    });
  }
  return new LocalStorageDriver(
    resolveLocalStorageDir(env.STORAGE_LOCAL_DIR ?? './storage-data', cwd),
  );
}
