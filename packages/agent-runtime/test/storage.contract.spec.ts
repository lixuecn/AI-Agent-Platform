import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StorageDriver } from '@agent-studio/contracts';
import { assertSafeKey, generateKey, LocalStorageDriver, S3StorageDriver, StorageError } from '../src';

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

function contract(name: string, make: () => Promise<{ driver: StorageDriver; cleanup: () => Promise<void> }>, skip = false) {
  describe.skipIf(skip)(`storage contract: ${name}`, () => {
    let driver: StorageDriver;
    let cleanup: () => Promise<void>;
    beforeAll(async () => ({ driver, cleanup } = await make()));
    afterAll(async () => cleanup?.());

    it('writes, reads, checks and deletes an object', async () => {
      const key = generateKey('test');
      await driver.put(key, Buffer.from('hello'), { contentType: 'text/plain', size: 5 });
      expect(await driver.exists(key)).toBe(true);
      expect(await readAll(await driver.get(key))).toBe('hello');
      await driver.delete(key);
      expect(await driver.exists(key)).toBe(false);
    });

    it('throws NOT_FOUND for a missing object', async () => {
      await expect(driver.get(generateKey('test'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it.each(['../etc/passwd', '/abs/key', 'a\\b', 'a//b', 'a/./b', ''])('rejects unsafe key %j', async (key) => {
      await expect(driver.put(key, Buffer.from('x'))).rejects.toBeInstanceOf(StorageError);
    });
  });
}

contract('local', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'storage-'));
  return { driver: new LocalStorageDriver(dir), cleanup: () => rm(dir, { recursive: true, force: true }) };
});

describe('local driver failure handling', () => {
  let dir: string;
  let driver: LocalStorageDriver;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'storage-fail-'));
    driver = new LocalStorageDriver(dir);
  });
  afterAll(async () => {
    await chmod(path.join(dir, 'locked'), 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps the existing object and leaves no temp file when a write fails', async () => {
    const key = 'docs/2026/12/report.txt';
    await driver.put(key, Buffer.from('original'));
    const failing = new Readable({
      read() {
        this.push('partial');
        this.destroy(new Error('stream broke'));
      },
    });
    await expect(driver.put(key, failing)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    expect(await readAll(await driver.get(key))).toBe('original');
    expect(await readdir(path.join(dir, 'docs/2026/12'))).toEqual(['report.txt']);
  });

  it.skipIf(process.getuid?.() === 0)('reports permission errors as STORAGE_UNAVAILABLE, not missing', async () => {
    await mkdir(path.join(dir, 'locked'), { recursive: true });
    await driver.put('locked/file.txt', Buffer.from('x'));
    await chmod(path.join(dir, 'locked'), 0o000);
    await expect(driver.exists('locked/file.txt')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    await expect(driver.get('locked/file.txt')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  });
});

const s3Configured = Boolean(process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID);
if (!s3Configured) console.info('[storage.contract] S3 未配置（S3_BUCKET/S3_ACCESS_KEY_ID），跳过 s3 驱动契约测试');
contract(
  's3',
  async () => ({
    driver: new S3StorageDriver({
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION ?? 'us-east-1',
      bucket: process.env.S3_BUCKET ?? '',
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
    }),
    cleanup: async () => {},
  }),
  !s3Configured,
);

describe('key helpers', () => {
  it('generates <category>/<yyyy>/<mm>/<uuid>', () => {
    const key = generateKey('artifacts', new Date('2026-03-05T00:00:00Z'));
    expect(key).toMatch(/^artifacts\/2026\/03\/[0-9a-f-]{36}$/);
    expect(() => assertSafeKey(key)).not.toThrow();
  });
});
