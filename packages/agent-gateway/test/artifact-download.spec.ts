import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ArtifactRejectedError, downloadArtifact, SafeHttpClient, SECURE_POLICY } from '../src';

/** 合法的 1×1 PNG。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG_HEAD = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const FILES: Record<string, Buffer | string> = {
  '/cat.png': PNG,
  '/fake.png': '<!DOCTYPE html><html><script>alert(1)</script></html>',
  '/jpeg.png': Buffer.concat([JPEG_HEAD, Buffer.alloc(100)]),
  '/broken.png': PNG.subarray(0, 40),
  '/note.txt': '你好，这是文本产物',
  '/page.txt': '<html><body>x</body></html>',
  '/doc.pdf': '%PDF-1.4\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF',
  '/data.json': '{"ok":true}',
  '/bad.json': '{oops',
  '/big.bin': Buffer.alloc(4096, 1),
};

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/busy.png') {
      res.writeHead(503);
      res.end();
      return;
    }
    const f = FILES[req.url ?? ''];
    if (f === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(f);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const dev = new SafeHttpClient({ policy: { allowInsecure: true } });
const all = ['image', 'file', 'text'];

async function rejected(p: Promise<unknown>) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ArtifactRejectedError);
  return (err as ArtifactRejectedError).code;
}

describe('09 REQ-005 产物隔离下载', () => {
  it('合法图片通过（完整解码），返回尺寸与字节', async () => {
    const r = await downloadArtifact(dev, `${base}/cat.png`, {
      allowedTypes: all,
      declaredType: 'image',
      declaredMime: 'image/png',
    });
    expect(r).toMatchObject({ mimeType: 'image/png', width: 1, height: 1, size: PNG.length });
  });

  it('声明 image/png 实为 HTML、实为 JPEG、结构损坏，都被拒绝（不信任响应头）', async () => {
    const opts = { allowedTypes: all, declaredType: 'image' as const, declaredMime: 'image/png' };
    expect(await rejected(downloadArtifact(dev, `${base}/fake.png`, opts))).toBe(
      'CONTENT_MISMATCH',
    );
    expect(await rejected(downloadArtifact(dev, `${base}/jpeg.png`, opts))).toBe(
      'CONTENT_MISMATCH',
    );
    expect(await rejected(downloadArtifact(dev, `${base}/broken.png`, opts))).toBe('DECODE_FAILED');
    expect(
      await rejected(
        downloadArtifact(dev, `${base}/cat.png`, { ...opts, declaredMime: 'image/svg+xml' }),
      ),
    ).toBe('TYPE_NOT_ALLOWED');
  });

  it('CR：损坏的 PNG 声明为 file / image/png 也不能绕过图片校验', async () => {
    const asFile = {
      allowedTypes: ['file'],
      declaredType: 'file' as const,
      declaredMime: 'image/png',
    };
    expect(await rejected(downloadArtifact(dev, `${base}/broken.png`, asFile))).toBe(
      'CONTENT_MISMATCH',
    );
    expect(
      await rejected(
        downloadArtifact(dev, `${base}/cat.png`, {
          ...asFile,
          declaredMime: 'application/octet-stream',
        }),
      ),
    ).toBe('CONTENT_MISMATCH');
  });

  it('指向私网、metadata 的产物地址被拒绝（生产策略）', async () => {
    const prod = new SafeHttpClient({ policy: SECURE_POLICY });
    const opts = { allowedTypes: all, declaredType: 'image' as const, declaredMime: 'image/png' };
    expect(await rejected(downloadArtifact(prod, `${base}/cat.png`, opts))).toBe('DOWNLOAD_FAILED');
    expect(await rejected(downloadArtifact(prod, 'https://169.254.169.254/x.png', opts))).toBe(
      'DOWNLOAD_FAILED',
    );
    expect(await rejected(downloadArtifact(prod, 'https://10.0.0.8/x.png', opts))).toBe(
      'DOWNLOAD_FAILED',
    );
  });

  it('类型不在注册允许范围、超过大小上限、HTTP 404 都被拒绝', async () => {
    expect(
      await rejected(
        downloadArtifact(dev, `${base}/cat.png`, {
          allowedTypes: ['text'],
          declaredType: 'image',
          declaredMime: 'image/png',
        }),
      ),
    ).toBe('TYPE_NOT_ALLOWED');
    expect(
      await rejected(
        downloadArtifact(dev, `${base}/big.bin`, {
          allowedTypes: all,
          declaredType: 'file',
          declaredMime: 'application/octet-stream',
          maxBytes: 1024,
        }),
      ),
    ).toBe('TOO_LARGE');
    expect(
      await rejected(
        downloadArtifact(dev, `${base}/missing.png`, {
          allowedTypes: all,
          declaredType: 'image',
          declaredMime: 'image/png',
        }),
      ),
    ).toBe('DOWNLOAD_FAILED');
  });

  it('14 REQ-001.03：连接失败、HTTP 5xx 可重试；404、地址被拒不可重试', async () => {
    const opts = { allowedTypes: all, declaredType: 'image' as const, declaredMime: 'image/png' };
    const errOf = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: unknown) => e as ArtifactRejectedError,
      );
    expect((await errOf(downloadArtifact(dev, `${base}/busy.png`, opts)))?.retryable).toBe(true);
    expect((await errOf(downloadArtifact(dev, 'http://127.0.0.1:1/x.png', opts)))?.retryable).toBe(
      true,
    );
    expect((await errOf(downloadArtifact(dev, `${base}/missing.png`, opts)))?.retryable).toBe(
      false,
    );
    const prod = new SafeHttpClient({ policy: SECURE_POLICY });
    expect((await errOf(downloadArtifact(prod, 'https://10.0.0.8/x.png', opts)))?.retryable).toBe(
      false,
    );
  });

  it('文本与文件：UTF-8 文本、PDF、JSON 通过；文本里是 HTML、JSON 不合法、文本声明却是二进制都拒绝', async () => {
    const text = { allowedTypes: all, declaredType: 'text' as const, declaredMime: 'text/plain' };
    expect((await downloadArtifact(dev, `${base}/note.txt`, text)).mimeType).toBe('text/plain');
    expect(await rejected(downloadArtifact(dev, `${base}/page.txt`, text))).toBe(
      'CONTENT_MISMATCH',
    );
    expect(await rejected(downloadArtifact(dev, `${base}/cat.png`, text))).toBe('CONTENT_MISMATCH');
    const file = (mime: string) => ({
      allowedTypes: all,
      declaredType: 'file' as const,
      declaredMime: mime,
    });
    expect((await downloadArtifact(dev, `${base}/doc.pdf`, file('application/pdf'))).mimeType).toBe(
      'application/pdf',
    );
    expect((await downloadArtifact(dev, `${base}/data.json`, file('application/json'))).size).toBe(
      11,
    );
    expect(
      await rejected(downloadArtifact(dev, `${base}/bad.json`, file('application/json'))),
    ).toBe('CONTENT_MISMATCH');
    expect(await rejected(downloadArtifact(dev, `${base}/doc.pdf`, file('application/zip')))).toBe(
      'CONTENT_MISMATCH',
    );
  });
});
