import { randomUUID } from 'node:crypto';

export class StorageError extends Error {
  constructor(
    public readonly code: 'INVALID_KEY' | 'NOT_FOUND' | 'STORAGE_UNAVAILABLE',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'StorageError';
  }
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** 拒绝路径穿越、绝对路径、反斜杠与空段（01 REQ-006.02）。 */
export function assertSafeKey(key: string): void {
  if (!key || key.length > 512) throw new StorageError('INVALID_KEY', 'storage key length invalid');
  if (key.startsWith('/') || key.includes('\\')) {
    throw new StorageError('INVALID_KEY', 'storage key must be relative and use "/"');
  }
  for (const seg of key.split('/')) {
    if (seg === '' || seg === '.' || seg === '..' || !SEGMENT.test(seg)) {
      throw new StorageError('INVALID_KEY', 'storage key contains an invalid segment');
    }
  }
}

/** 生成服务端 key：`<类别>/<yyyy>/<mm>/<uuid>`。 */
export function generateKey(category: string, now: Date = new Date()): string {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const key = `${category}/${yyyy}/${mm}/${randomUUID()}`;
  assertSafeKey(key);
  return key;
}
