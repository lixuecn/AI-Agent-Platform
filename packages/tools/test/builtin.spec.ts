import { createHash } from 'node:crypto';
import { fileTypeFromBuffer } from 'file-type';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TRANSIENT_RETRY_DELAYS_MS } from '../src/retry';
import {
  createBuiltinRegistry,
  createImageProvider,
  imageRequestBody,
  MAX_IMAGE_BYTES,
  type ImageProvider,
  imageProviderEnvSchema,
  InMemoryPlatformQuery,
  MockImageProvider,
  OpenAICompatibleImageProvider,
  sanitizeFilename,
  ToolGateway,
} from '../src';
import { deflateSync } from 'node:zlib';
import {
  b64Fetch,
  craftPng,
  makeCtx,
  readAll,
  SAMPLE_JPEG,
  SAMPLE_WEBP,
  tmpStorage,
} from './fixtures';

// 调用内短暂故障重试：测试中缩短间隔
const savedDelays = [...TRANSIENT_RETRY_DELAYS_MS];
beforeAll(() => TRANSIENT_RETRY_DELAYS_MS.splice(0, savedDelays.length, 1, 1));
afterAll(() =>
  TRANSIENT_RETRY_DELAYS_MS.splice(0, TRANSIENT_RETRY_DELAYS_MS.length, ...savedDelays),
);

const USER_A = 'user-a';
const USER_B = 'user-b';
const JOB_B = '11111111-1111-4111-8111-111111111111';

function setup(imageProvider: ImageProvider = new MockImageProvider()) {
  const storage = tmpStorage();
  const registry = createBuiltinRegistry({
    storage,
    imageProvider,
    platformQuery: new InMemoryPlatformQuery({
      agents: [
        { id: 'a1', name: '翻译助手', description: '中英翻译', tags: ['翻译'] },
        { id: 'a2', name: '海报设计', description: '生成海报', tags: ['设计'] },
      ],
      jobs: [
        {
          id: JOB_B,
          userId: USER_B,
          title: 'B 的任务',
          status: 'RUNNING',
          createdAt: '2026-12-19T00:00:00Z',
        },
      ],
    }),
  });
  return { storage, gateway: new ToolGateway(registry) };
}

describe('04 REQ-003.01 file.generate', () => {
  it('生成 Markdown 文件后存储中存在对象且 sha256 匹配', async () => {
    const { storage, gateway } = setup();
    const content = '# 报告\n\n内容';
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'file.generate',
      args: { filename: '../../etc/报告.md', mimeType: 'text/markdown', content },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const out = res.output as {
      storageKey: string;
      sha256: string;
      filename: string;
      size: number;
    };
    expect(out.filename).toBe('报告.md');
    expect(out.storageKey).toMatch(/^artifacts\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/);
    const stored = await readAll(await storage.get(out.storageKey));
    expect(stored.toString('utf8')).toBe(content);
    expect(out.sha256).toBe(createHash('sha256').update(stored).digest('hex'));
    expect(out.size).toBe(Buffer.byteLength(content));
    expect(res.artifacts).toHaveLength(1);
  });

  it('内容超过 1 MB 或类型不允许时返回 TOOL_INVALID_ARGS', async () => {
    const { gateway } = setup();
    const big = await gateway.invoke(makeCtx().ctx, {
      toolId: 'file.generate',
      args: { filename: 'a.txt', mimeType: 'text/plain', content: 'x'.repeat(1024 * 1024 + 1) },
    });
    expect(big).toMatchObject({ ok: false, error: { code: 'TOOL_INVALID_ARGS' } });
    const html = await gateway.invoke(makeCtx().ctx, {
      toolId: 'file.generate',
      args: { filename: 'a.html', mimeType: 'text/html', content: '<script>' },
    });
    expect(html).toMatchObject({ ok: false, error: { code: 'TOOL_INVALID_ARGS' } });
  });

  it.each([
    ['..\\..\\win.txt', 'win.txt'],
    ['a/b/c.md', 'c.md'],
    ['...hidden', 'hidden'],
    ['a<b>:c?.txt', 'a_b_c_.txt'],
    ['////', 'file'],
    ['长'.repeat(150), '长'.repeat(100)],
  ])('文件名清洗 %j → %j', (input, expected) => {
    expect(sanitizeFilename(input)).toBe(expected);
  });
});

describe('04 REQ-003.02 image.generate', () => {
  it('mock 模式返回 PNG 产物且 simulated=true', async () => {
    const { storage, gateway } = setup();
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: '夕阳下的城市', size: '512x512' },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const out = res.output as { storageKey: string; mimeType: string; simulated: boolean };
    expect(out).toMatchObject({ mimeType: 'image/png', simulated: true });
    expect(res.artifacts[0]).toMatchObject({ simulated: true });
    const png = await readAll(await storage.get(out.storageKey));
    expect((await fileTypeFromBuffer(png))?.mime).toBe('image/png');
    expect(png.readUInt32BE(16)).toBe(512); // IHDR width
  });

  it('供应商返回非图片内容时返回 TOOL_PROVIDER_ERROR', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        data: [{ b64_json: Buffer.from('<html>not an image</html>').toString('base64') }],
      }),
    );
    const provider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'sk-test',
      model: 'img-1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const { gateway } = setup(provider);
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'x', size: '512x512' },
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'TOOL_PROVIDER_ERROR' } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://img.example.com/v1/images/generations');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: 'img-1',
      size: '512x512',
      response_format: 'b64_json',
    });
  });

  it('供应商 5xx 可重试、4xx 不可重试；错误信息不含密钥', async () => {
    for (const [status, retryable] of [
      [503, true],
      [400, false],
    ] as const) {
      const provider = new OpenAICompatibleImageProvider({
        baseUrl: 'https://img.example.com/v1',
        apiKey: 'sk-secret',
        model: 'img-1',
        fetchImpl: (async () => new Response('err', { status })) as typeof fetch,
      });
      const { gateway } = setup(provider);
      const res = await gateway.invoke(makeCtx().ctx, {
        toolId: 'image.generate',
        args: { prompt: 'x' },
      });
      expect(res).toMatchObject({ ok: false, error: { code: 'TOOL_PROVIDER_ERROR', retryable } });
      expect(JSON.stringify(res)).not.toContain('sk-secret');
    }
  });

  it('供应商返回 PNG 时写入存储（不标注模拟）', async () => {
    const png = (
      await new MockImageProvider().generate({
        prompt: 'p',
        size: '512x512',
        signal: new AbortController().signal,
      })
    ).data;
    const provider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      model: 'img-1',
      fetchImpl: (async () =>
        Response.json({ data: [{ b64_json: png.toString('base64') }] })) as typeof fetch,
    });
    const { gateway } = setup(provider);
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'x' },
    });
    expect(res.ok && (res.output as { simulated: boolean }).simulated).toBe(false);
  });

  it('按模型选择请求参数：GPT Image 不带 response_format 并映射尺寸（CR）', () => {
    expect(imageRequestBody('gpt-image-1', { prompt: 'p', size: '1024x1792' })).toEqual({
      model: 'gpt-image-1',
      prompt: 'p',
      size: '1024x1536',
      n: 1,
    });
    expect(imageRequestBody('dall-e-3', { prompt: 'p', size: '512x512', style: '水彩' })).toEqual({
      model: 'dall-e-3',
      prompt: 'p\n\nStyle: 水彩',
      size: '1024x1024',
      n: 1,
      response_format: 'b64_json',
    });
  });

  it('超大图片在解码与缓冲前被拒绝（CR）', async () => {
    const hugeB64 = 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8);
    const b64Provider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      model: 'gpt-image-1',
      fetchImpl: (async () => Response.json({ data: [{ b64_json: hugeB64 }] })) as typeof fetch,
    });
    const r1 = await setup(b64Provider).gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'x' },
    });
    expect(r1).toMatchObject({ ok: false, error: { code: 'TOOL_PROVIDER_ERROR' } });

    // URL 下载：无 Content-Length 的流式响应超过上限时中止
    let served = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        served += 1024 * 1024;
        controller.enqueue(new Uint8Array(1024 * 1024));
        if (served > MAX_IMAGE_BYTES * 2) controller.close();
      },
    });
    const serve = (async (u: string) =>
      u.endsWith('/images/generations')
        ? Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] })
        : new Response(stream)) as unknown as typeof fetch;
    const urlProvider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      downloadHosts: ['cdn.example.com'],
      model: 'dall-e-3',
      fetchImpl: serve,
      downloadImpl: (u, init) => serve(u, init),
    });
    const r2 = await setup(urlProvider).gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'y' },
    });
    expect(r2).toMatchObject({ ok: false, error: { code: 'TOOL_PROVIDER_ERROR' } });
    expect(served).toBeLessThanOrEqual(MAX_IMAGE_BYTES + 2 * 1024 * 1024);
  });

  it.each([
    ['只有 JPEG 文件头', Buffer.from([0xff, 0xd8, 0xff])],
    ['只有 PNG 签名与部分 IHDR', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
  ])('损坏图片返回 TOOL_PROVIDER_ERROR 且不写存储：%s（P2-02）', async (_name, data) => {
    const provider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      model: 'img-1',
      fetchImpl: (async () =>
        Response.json({ data: [{ b64_json: data.toString('base64') }] })) as typeof fetch,
    });
    const { storage, gateway } = setup(provider);
    const put = vi.spyOn(storage, 'put');
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'x' },
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'TOOL_PROVIDER_ERROR' } });
    expect(put).not.toHaveBeenCalled();
  });

  const providerOf = (fetchImpl: typeof fetch, model = 'img-1') =>
    new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      downloadHosts: ['cdn.example.com'],
      model,
      fetchImpl,
      downloadImpl: (u, init) => fetchImpl(u, init),
    });

  it.each([
    ['57 字节 PNG：IDAT 为空', craftPng(1, 1, Buffer.alloc(0))],
    ['PNG：IDAT 解压后字节数不足', craftPng(8, 8, deflateSync(Buffer.alloc(10)))],
    ['PNG：IDAT 不是合法压缩流', craftPng(1, 1, Buffer.from('not-zlib'))],
    [
      '17 字节 JPEG：只有帧头没有扫描数据',
      Buffer.from('ffd8ffc0000b080001000101011100ffd9', 'hex'),
    ],
    [
      'JPEG：截掉扫描数据',
      Buffer.concat([
        SAMPLE_JPEG.subarray(0, SAMPLE_JPEG.indexOf(Buffer.from([0xff, 0xda])) + 14),
        Buffer.from([0xff, 0xd9]),
      ]),
    ],
    [
      '30 字节 WebP：只有 VP8X 扩展头',
      Buffer.concat([
        Buffer.from('RIFF'),
        Buffer.from([22, 0, 0, 0]),
        Buffer.from('WEBPVP8X'),
        Buffer.from([10, 0, 0, 0]),
        Buffer.alloc(10),
      ]),
    ],
    [
      'WebP：VP8 首分区被截断',
      Buffer.concat([
        SAMPLE_WEBP.lossy.subarray(0, 4),
        Buffer.from([24, 0, 0, 0]),
        SAMPLE_WEBP.lossy.subarray(8, 12),
        Buffer.from('VP8 '),
        Buffer.from([12, 0, 0, 0]),
        SAMPLE_WEBP.lossy.subarray(20, 32),
      ]),
    ],
    // R2 P2-01：结构合法但像素数据无法解码（Codex 第 2 轮复现样本）
    ['69 字节 PNG：滤波类型非法', craftPng(1, 1, deflateSync(Buffer.from([5, 0, 0, 0])))],
    [
      '37 字节 JPEG：空 DQT/DHT，扫描后无数据',
      Buffer.from(
        'ffd8ffdb0002ffc40002ffc0000b080001000101011100ffda0008010100003f00ffd9ffd9',
        'hex',
      ),
    ],
    [
      '26 字节 WebP：VP8L 头后仅 1 字节',
      Buffer.from('5249464612000000574542505650384c060000002f0000000000', 'hex'),
    ],
  ])('无有效图像数据的图片被拒绝且不写存储：%s（R1-03）', async (_name, data) => {
    const { storage, gateway } = setup(providerOf(b64Fetch(data)));
    const put = vi.spyOn(storage, 'put');
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'x' },
    });
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
    });
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    ['JPEG', SAMPLE_JPEG, 'image/jpeg'],
    ['WebP 有损', SAMPLE_WEBP.lossy, 'image/webp'],
    ['WebP 无损', SAMPLE_WEBP.lossless, 'image/webp'],
    ['WebP VP8X+Alpha', SAMPLE_WEBP.alpha, 'image/webp'],
  ])('真实 %s 图片通过校验并写入存储（R1-03）', async (_name, data, mime) => {
    const { storage, gateway } = setup(providerOf(b64Fetch(data)));
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'x' },
    });
    expect(res).toMatchObject({ ok: true, output: { mimeType: mime, size: data.length } });
    if (!res.ok) return;
    const stored = await readAll(
      await storage.get((res.output as { storageKey: string }).storageKey),
    );
    expect(stored.equals(data)).toBe(true);
  });

  it('供应商错误分类一致：2xx 后正文中断与字段类型错误不可重试、下载 429 调用内重试后不可自动重试（R1-07，04 重开）', async () => {
    const invoke = (fetchImpl: typeof fetch) =>
      setup(providerOf(fetchImpl)).gateway.invoke(makeCtx().ctx, {
        toolId: 'image.generate',
        args: { prompt: 'x' },
      });
    const broken = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"data":[{"b64_'));
          },
          pull(c) {
            c.error(new TypeError('terminated'));
          },
        }),
      )) as unknown as typeof fetch;
    // 生成接口已返回 2xx（已计费）后正文中断：不可自动重新生成（04 重开 R2）
    expect(await invoke(broken)).toMatchObject({
      ok: false,
      error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
    });
    const numeric = (async () => Response.json({ data: [{ b64_json: 12345 }] })) as typeof fetch;
    expect(await invoke(numeric)).toMatchObject({
      ok: false,
      error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
    });
    const notJson = (async () => new Response('<html>')) as unknown as typeof fetch;
    expect(await invoke(notJson)).toMatchObject({
      ok: false,
      error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
    });
    for (const item of [
      { b64_json: 7, url: 'https://cdn.example.com/a.png' },
      { b64_json: 'YWJj', url: 42 },
    ]) {
      const mixed = (async () => Response.json({ data: [item] })) as typeof fetch;
      expect(await invoke(mixed)).toMatchObject({
        ok: false,
        error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
      });
    }
    // 下载 429：调用内重试；仍失败时图片已生成（已计费），不可自动重试以免重复付费（04 重开 R1）
    const limited = vi.fn(async (u: string) =>
      u.endsWith('/images/generations')
        ? Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] })
        : new Response('slow down', { status: 429 }),
    );
    expect(await invoke(limited as unknown as typeof fetch)).toMatchObject({
      ok: false,
      error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
    });
    expect(limited.mock.calls.map(([u]) => u.endsWith('/images/generations'))).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('图片下载中断：调用内重试，仍失败时为供应商错误且不可自动重试（P3-02，04 重开 R1）', async () => {
    const serve = (async (u: string) => {
      if (u.endsWith('/images/generations'))
        return Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] });
      throw new TypeError('socket hang up');
    }) as unknown as typeof fetch;
    const provider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      downloadHosts: ['cdn.example.com'],
      model: 'dall-e-3',
      fetchImpl: serve,
      downloadImpl: (u, init) => serve(u, init),
    });
    const res = await setup(provider).gateway.invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'x' },
    });
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
    });
  });

  it('图片供应商配置：openai-compatible 缺少配置时校验失败，默认 mock', () => {
    expect(createImageProvider(imageProviderEnvSchema.parse({}))).toBeInstanceOf(MockImageProvider);
    expect(imageProviderEnvSchema.safeParse({ IMAGE_PROVIDER: 'openai-compatible' }).success).toBe(
      false,
    );
    const p = createImageProvider(
      imageProviderEnvSchema.parse({
        IMAGE_PROVIDER: 'openai-compatible',
        IMAGE_API_BASE_URL: 'https://x.example.com/v1',
        IMAGE_API_KEY: 'k',
        IMAGE_MODEL: 'm',
      }),
    );
    expect(p).toMatchObject({ name: 'openai', model: 'm' });
  });
});

describe('04 REQ-003.03 platform.query', () => {
  it('用户 A 的运行查询用户 B 的任务返回未找到', async () => {
    const { gateway } = setup();
    const asA = await gateway.invoke(makeCtx({ userId: USER_A }).ctx, {
      toolId: 'platform.query',
      args: { operation: 'getMyJobSummary', jobId: JOB_B },
    });
    expect(asA).toMatchObject({ ok: true, output: { found: false, job: null } });
    const asB = await gateway.invoke(makeCtx({ userId: USER_B }).ctx, {
      toolId: 'platform.query',
      args: { operation: 'getMyJobSummary', jobId: JOB_B },
    });
    expect(asB).toMatchObject({
      ok: true,
      output: { found: true, job: { id: JOB_B, status: 'RUNNING' } },
    });
  });

  it('按标签/关键词列出公开 Agent，limit 最多 20', async () => {
    const { gateway } = setup();
    const res = await gateway.invoke(makeCtx().ctx, {
      toolId: 'platform.query',
      args: { operation: 'listPublicAgents', keyword: '翻译' },
    });
    expect(res).toMatchObject({ ok: true, output: { agents: [{ id: 'a1' }] } });
    const tooMany = await gateway.invoke(makeCtx().ctx, {
      toolId: 'platform.query',
      args: { operation: 'listPublicAgents', limit: 21 },
    });
    expect(tooMany).toMatchObject({ ok: false, error: { code: 'TOOL_INVALID_ARGS' } });
    const badOp = await gateway.invoke(makeCtx().ctx, {
      toolId: 'platform.query',
      args: { operation: 'deleteEverything' },
    });
    expect(badOp).toMatchObject({ ok: false, error: { code: 'TOOL_INVALID_ARGS' } });
  });
});
