import type { Readable } from 'node:stream';

export interface StorageObjectMeta {
  contentType?: string;
  size?: number;
}

/** 对象存储驱动接口（01 DES-006）。key 由服务端生成。 */
export interface StorageDriver {
  put(key: string, body: Readable | Buffer, meta?: StorageObjectMeta): Promise<void>;
  get(key: string): Promise<Readable>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export type StorageDriverName = 'local' | 's3';
