import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StorageDriver } from '@agent-studio/contracts';
import {
  createBuiltinRegistry,
  imageGenerateTool,
  type ImageProvider,
  InMemoryIdempotencyStore,
  InMemoryPlatformQuery,
  isAllowedDownloadHost,
  MockImageProvider,
  OpenAICompatibleImageProvider,
  ToolGateway,
  ToolRegistry,
  type ToolSettlementEvent,
} from '../src';
import { TRANSIENT_RETRY_DELAYS_MS } from '../src/retry';
import { isBlockedAddress, requestPinned, safeHttpsGet } from '../src/providers/safe-download';
import { makeCtx, readAll, tmpStorage } from './fixtures';

/** 04 重开（2026-12-19）：Codex 高危问题回归测试。 */

function countingProvider() {
  const inner = new MockImageProvider();
  const generate = vi.fn((req: Parameters<ImageProvider['generate']>[0]) => inner.generate(req));
  const provider: ImageProvider = { name: inner.name, model: inner.model, generate };
  return { provider, generate };
}

/** 前 failures 次 put 失败的存储。 */
function flakyStorage(failures: number) {
  const real = tmpStorage();
  let calls = 0;
  const storage: StorageDriver = Object.create(real) as StorageDriver;
  storage.put = async (...args: Parameters<StorageDriver['put']>) => {
    calls += 1;
    if (calls <= failures) throw new Error('storage down');
    return real.put(...args);
  };
  return { storage, real, puts: () => calls };
}

function gatewayWith(storage: StorageDriver, imageProvider: ImageProvider) {
  return new ToolGateway(
    createBuiltinRegistry({
      storage,
      imageProvider,
      platformQuery: new InMemoryPlatformQuery({ agents: [], jobs: [] }),
    }),
  );
}

const savedDelays = [...TRANSIENT_RETRY_DELAYS_MS];
beforeAll(() => TRANSIENT_RETRY_DELAYS_MS.splice(0, savedDelays.length, 1, 1));
afterAll(() =>
  TRANSIENT_RETRY_DELAYS_MS.splice(0, TRANSIENT_RETRY_DELAYS_MS.length, ...savedDelays),
);

describe('04 重开 #2 图片已生成但存储失败时不重复付费生成', () => {
  it('存储短暂故障在调用内重试恢复，供应商只调用一次', async () => {
    const { provider, generate } = countingProvider();
    const { storage, puts } = flakyStorage(1);
    const res = await gatewayWith(storage, provider).invoke(makeCtx().ctx, {
      toolId: 'image.generate',
      args: { prompt: 'cat' },
    });
    expect(res.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(puts()).toBe(2);
  });

  it('调用内重试耗尽后返回可重试错误；再次调用复用检查点，不再调用供应商', async () => {
    const { provider, generate } = countingProvider();
    const { storage, real, puts } = flakyStorage(3);
    const settlements: ToolSettlementEvent[] = [];
    const idempotency = new InMemoryIdempotencyStore();
    const mk = () => {
      const c = makeCtx({ idempotency });
      c.ctx.recorder.settlement = (e) => {
        settlements.push(e);
      };
      return c;
    };
    const gateway = gatewayWith(storage, provider);
    const first = mk();
    const r1 = await gateway.invoke(first.ctx, {
      toolId: 'image.generate',
      args: { prompt: 'cat' },
    });
    expect(r1).toMatchObject({
      ok: false,
      error: { code: 'TOOL_EXECUTION_FAILED', retryable: true },
    });
    expect(puts()).toBe(3);
    expect(first.usage).toHaveLength(0);

    const second = mk();
    const r2 = await gateway.invoke(second.ctx, {
      toolId: 'image.generate',
      args: { prompt: 'cat' },
    });
    expect(r2.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(second.usage).toHaveLength(1);
    // 存储中的就是首次生成的图片
    const expected = (
      await new MockImageProvider().generate({
        prompt: 'cat',
        size: '1024x1024',
        signal: new AbortController().signal,
      })
    ).data;
    if (!r2.ok) throw new Error('unreachable');
    const key = (r2.output as { storageKey: string }).storageKey;
    expect((await readAll(await real.get(key))).equals(expected)).toBe(true);
    // 检查点可复用，不需要成本对账
    expect(settlements.filter((s) => s.outcome === 'side_effect_failed')).toHaveLength(0);
  });

  it('检查点保存失败且存储失败时不可自动重试，上报 side_effect_failed（含供应商成本），不向用户计费', async () => {
    const { provider, generate } = countingProvider();
    const { storage } = flakyStorage(Number.POSITIVE_INFINITY);
    const idempotency = new InMemoryIdempotencyStore();
    idempotency.saveCheckpoint = async () => false;
    const settlements: ToolSettlementEvent[] = [];
    const { ctx, usage } = makeCtx({ idempotency });
    ctx.recorder.settlement = (e) => {
      settlements.push(e);
    };
    const res = await gatewayWith(storage, provider).invoke(ctx, {
      toolId: 'image.generate',
      args: { prompt: 'cat' },
    });
    // 图片无法复用：再次执行就会重复付费，因此不可自动重试（04 重开 R1）
    expect(res).toMatchObject({ ok: false, error: { retryable: false } });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(usage).toHaveLength(0);
    expect(settlements).toEqual([
      expect.objectContaining({
        outcome: 'side_effect_failed',
        usage: { kind: 'IMAGE', provider: 'mock', model: 'mock-image', units: 1 },
      }),
    ]);
  });

  it('检查点读取故障不当作未命中：返回可重试错误，不重新调用供应商（04 重开 R1）', async () => {
    const { provider, generate } = countingProvider();
    const { storage } = flakyStorage(3);
    const idempotency = new InMemoryIdempotencyStore();
    const gateway = gatewayWith(storage, provider);
    const call = { toolId: 'image.generate', args: { prompt: 'cat' } };
    expect(await gateway.invoke(makeCtx({ idempotency }).ctx, call)).toMatchObject({
      ok: false,
      error: { retryable: true },
    });
    const realLoad = idempotency.loadCheckpoint.bind(idempotency);
    idempotency.loadCheckpoint = async () => {
      throw new Error('store down');
    };
    expect(await gateway.invoke(makeCtx({ idempotency }).ctx, call)).toMatchObject({
      ok: false,
      error: { code: 'TOOL_EXECUTION_FAILED', retryable: true },
    });
    expect(generate).toHaveBeenCalledTimes(1);
    // 读取恢复后复用检查点完成
    idempotency.loadCheckpoint = realLoad;
    expect((await gateway.invoke(makeCtx({ idempotency }).ctx, call)).ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('URL 图片下载持续失败：调用内重试，仍失败时不可自动重试并上报供应商成本（04 重开 R1）', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] }),
    );
    const downloadImpl = vi.fn(async () => new Response('busy', { status: 503 }));
    const p = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      model: 'dall-e-3',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      downloadHosts: ['cdn.example.com'],
      downloadImpl,
    });
    const settlements: ToolSettlementEvent[] = [];
    const { ctx, usage } = makeCtx();
    ctx.recorder.settlement = (e) => {
      settlements.push(e);
    };
    const res = await gatewayWith(tmpStorage(), p).invoke(ctx, {
      toolId: 'image.generate',
      args: { prompt: 'cat' },
    });
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'TOOL_PROVIDER_ERROR', retryable: false },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(downloadImpl).toHaveBeenCalledTimes(3);
    expect(usage).toHaveLength(0);
    expect(settlements).toEqual([
      expect.objectContaining({
        outcome: 'side_effect_failed',
        usage: { kind: 'IMAGE', provider: 'openai', model: 'dall-e-3', units: 1 },
      }),
    ]);
  });

  it('成功完成后检查点被清除，复用键只回放结果', async () => {
    const store = new InMemoryIdempotencyStore();
    const { provider, generate } = countingProvider();
    const gateway = gatewayWith(tmpStorage(), provider);
    const r1 = await gateway.invoke(makeCtx({ idempotency: store }).ctx, {
      toolId: 'image.generate',
      args: { prompt: 'dog' },
    });
    const r2 = await gateway.invoke(makeCtx({ idempotency: store }).ctx, {
      toolId: 'image.generate',
      args: { prompt: 'dog' },
    });
    expect(r1.ok && r2.ok).toBe(true);
    expect(r2).toMatchObject({ cached: true });
    expect(generate).toHaveBeenCalledTimes(1);
    const anyKey = [...(store as unknown as { checkpoints: Map<string, unknown> }).checkpoints];
    expect(anyKey).toHaveLength(0);
  });
});

describe('04 重开 R2：已付费后超时、取消、正文中断与跨模型恢复', () => {
  /** URL 图片供应商：生成成功（已计费），下载由 downloadImpl 决定。 */
  function urlProvider(downloadImpl: (u: string, i: { signal: AbortSignal }) => Promise<Response>) {
    const fetchImpl = vi.fn(async () =>
      Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] }),
    );
    const provider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      model: 'dall-e-3',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      downloadHosts: ['cdn.example.com'],
      downloadImpl,
    });
    return { provider, fetchImpl };
  }
  /** 挂起直到中止的下载。 */
  const hangingDownload = (_u: string, init: { signal: AbortSignal }) =>
    new Promise<Response>((_r, reject) =>
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
    );
  const cost = { kind: 'IMAGE', provider: 'openai', model: 'dall-e-3', units: 1 };

  function withSettlements(over: Parameters<typeof makeCtx>[0] = {}) {
    const settlements: ToolSettlementEvent[] = [];
    const c = makeCtx(over);
    c.ctx.recorder.settlement = (e) => {
      settlements.push(e);
    };
    return { ...c, settlements };
  }

  it('下载期间网关超时：返回不可自动重试的超时错误，后台上报 side_effect_failed', async () => {
    const { provider, fetchImpl } = urlProvider(hangingDownload);
    const def = { ...imageGenerateTool({ storage: tmpStorage(), provider }), timeoutMs: 200 };
    const gateway = new ToolGateway(new ToolRegistry().register(def));
    const { ctx, usage, settlements } = withSettlements();
    const res = await gateway.invoke(ctx, { toolId: 'image.generate', args: { prompt: 'cat' } });
    expect(res).toMatchObject({ ok: false, error: { code: 'TOOL_TIMEOUT', retryable: false } });
    await vi.waitFor(() => expect(settlements).toHaveLength(2));
    expect(settlements[0]).toMatchObject({ outcome: 'side_effect_failed', usage: cost });
    expect(settlements[1]).toMatchObject({ outcome: 'released' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(usage).toHaveLength(0);
  });

  it('生成前超时（未付费）仍可重试，不上报成本', async () => {
    const provider: ImageProvider = {
      name: 'openai',
      model: 'dall-e-3',
      generate: (req) =>
        new Promise((_r, reject) =>
          req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }),
        ),
    };
    const def = { ...imageGenerateTool({ storage: tmpStorage(), provider }), timeoutMs: 200 };
    const gateway = new ToolGateway(new ToolRegistry().register(def));
    const { ctx, settlements } = withSettlements();
    const res = await gateway.invoke(ctx, { toolId: 'image.generate', args: { prompt: 'cat' } });
    expect(res).toMatchObject({ ok: false, error: { code: 'TOOL_TIMEOUT', retryable: true } });
    await vi.waitFor(() => expect(settlements).toHaveLength(1));
    expect(settlements[0]).toMatchObject({ outcome: 'released' });
  });

  it('下载期间取消运行：不记账，后台上报 side_effect_failed', async () => {
    const { provider } = urlProvider(hangingDownload);
    const ac = new AbortController();
    const { ctx, usage, settlements } = withSettlements({ signal: ac.signal });
    const pending = gatewayWith(tmpStorage(), provider).invoke(ctx, {
      toolId: 'image.generate',
      args: { prompt: 'cat' },
    });
    setTimeout(() => ac.abort(), 50);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'RUN_CANCELLED' } });
    await vi.waitFor(() =>
      expect(settlements.map((s) => s.outcome)).toEqual(['side_effect_failed', 'released']),
    );
    expect(usage).toHaveLength(0);
  });

  it('生成接口 2xx 后正文中断：不可自动重试并上报成本，同键不会被自动重新生成', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"data":[{"b64_'));
            },
            pull(c) {
              c.error(new TypeError('terminated'));
            },
          }),
        ),
    );
    const provider = new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      model: 'dall-e-3',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const { ctx, settlements } = withSettlements();
    const res = await gatewayWith(tmpStorage(), provider).invoke(ctx, {
      toolId: 'image.generate',
      args: { prompt: 'cat' },
    });
    expect(res).toMatchObject({ ok: false, error: { retryable: false } });
    expect(settlements).toEqual([
      expect.objectContaining({ outcome: 'side_effect_failed', usage: cost }),
    ]);
  });

  it('检查点恢复按首次生成的供应商与模型记账（换模型配置的 Worker 接手）', async () => {
    const idempotency = new InMemoryIdempotencyStore();
    const { storage } = flakyStorage(3);
    const modelA: ImageProvider = {
      name: 'mock',
      model: 'model-a',
      generate: (r) => new MockImageProvider().generate(r),
    };
    const genB = vi.fn((r: Parameters<ImageProvider['generate']>[0]) =>
      new MockImageProvider().generate(r),
    );
    const modelB: ImageProvider = { name: 'mock', model: 'model-b', generate: genB };
    const call = { toolId: 'image.generate', args: { prompt: 'cat' } };
    const first = await gatewayWith(storage, modelA).invoke(makeCtx({ idempotency }).ctx, call);
    expect(first.ok).toBe(false);
    const second = makeCtx({ idempotency });
    expect((await gatewayWith(storage, modelB).invoke(second.ctx, call)).ok).toBe(true);
    expect(genB).not.toHaveBeenCalled();
    expect(second.usage).toEqual([
      expect.objectContaining({
        usage: { kind: 'IMAGE', provider: 'mock', model: 'model-a', units: 1 },
      }),
    ]);
  });
});

describe('04 重开 #3 图片 URL 下载的出站限制（SSRF）', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    'fd00::1',
    'fe80::1',
    '64:ff9b::7f00:1',
    'not-an-ip',
  ])('拒绝非公网地址 %s', (addr) => {
    expect(isBlockedAddress(addr)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('允许公网地址 %s', (addr) => {
    expect(isBlockedAddress(addr)).toBe(false);
  });

  it('白名单：精确匹配，"." 开头匹配子域名（不含自身与相似域名）', () => {
    expect(isAllowedDownloadHost('cdn.example.com', ['cdn.example.com'])).toBe(true);
    expect(isAllowedDownloadHost('CDN.example.com.', ['cdn.example.com'])).toBe(true);
    expect(isAllowedDownloadHost('a.b.example.com', ['.example.com'])).toBe(true);
    expect(isAllowedDownloadHost('example.com', ['.example.com'])).toBe(false);
    expect(isAllowedDownloadHost('evilexample.com', ['.example.com'])).toBe(false);
    expect(isAllowedDownloadHost('cdn.example.com', [])).toBe(false);
  });

  it.each([
    'http://cdn.example.com/a.png',
    'https://u:p@cdn.example.com/a.png',
    'https://127.0.0.1/a.png',
    'https://[::1]/a.png',
    'https://[::ffff:169.254.169.254]/a.png',
  ])('safeHttpsGet 拒绝不安全地址 %s', async (url) => {
    const lookup = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]);
    await expect(
      safeHttpsGet(url, { signal: new AbortController().signal, lookup }),
    ).rejects.toMatchObject({ code: 'TOOL_PROVIDER_ERROR', retryable: false });
  });

  it('解析结果只要有一个内网地址就拒绝（不建立连接）', async () => {
    const lookup = vi.fn(async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    await expect(
      safeHttpsGet('https://cdn.example.com/a.png', {
        signal: new AbortController().signal,
        lookup,
      }),
    ).rejects.toMatchObject({ message: '图片地址不安全' });
    expect(lookup).toHaveBeenCalledWith('cdn.example.com');
  });

  function provider(over: Partial<ConstructorParameters<typeof OpenAICompatibleImageProvider>[0]>) {
    return new OpenAICompatibleImageProvider({
      baseUrl: 'https://img.example.com/v1',
      apiKey: 'k',
      model: 'dall-e-3',
      fetchImpl: (async () =>
        Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] })) as typeof fetch,
      ...over,
    });
  }
  const gen = (p: ImageProvider) =>
    p.generate({ prompt: 'x', size: '1024x1024', signal: new AbortController().signal });

  it('主机不在白名单（或白名单为空）时拒绝，不发起下载', async () => {
    const downloadImpl = vi.fn(async () => new Response('x'));
    await expect(gen(provider({ downloadImpl }))).rejects.toMatchObject({
      message: '图片地址不安全',
      retryable: false,
    });
    await expect(
      gen(provider({ downloadImpl, downloadHosts: ['other.example.com'] })),
    ).rejects.toMatchObject({ message: '图片地址不安全' });
    expect(downloadImpl).not.toHaveBeenCalled();
  });

  it('重定向被拒绝且不可重试（不跟随、不重试）', async () => {
    const downloadImpl = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
    );
    await expect(
      gen(provider({ downloadImpl, downloadHosts: ['cdn.example.com'] })),
    ).rejects.toMatchObject({ message: '图片地址发生重定向，已拒绝', retryable: false });
    expect(downloadImpl).toHaveBeenCalledTimes(1);
  });

  it('只注入 fetchImpl 时下载仍走安全路径，不用 fetchImpl 下载（04 重开 R1）', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ data: [{ url: 'https://localhost/a.png' }] }),
    );
    // localhost 在白名单中，但解析到回环地址，被安全下载拒绝
    await expect(
      gen(
        provider({ fetchImpl: fetchImpl as unknown as typeof fetch, downloadHosts: ['localhost'] }),
      ),
    ).rejects.toMatchObject({ message: '图片地址不安全', retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('白名单主机解析到云元数据地址（DNS 重绑定）时被拒绝', async () => {
    const lookup = vi.fn(async () => [{ address: '169.254.169.254', family: 4 }]);
    await expect(
      gen(
        provider({
          downloadHosts: ['cdn.example.com'],
          downloadImpl: (url, init) => safeHttpsGet(url, { ...init, lookup }),
        }),
      ),
    ).rejects.toMatchObject({ message: '图片地址不安全', retryable: false });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  let hasOpenssl = true;
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    hasOpenssl = false;
  }

  describe.skipIf(!hasOpenssl)('固定连接地址（本地 HTTPS 服务）', () => {
    let server: https.Server;
    let port = 0;
    let cert = '';
    beforeAll(async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'tls-'));
      const key = path.join(dir, 'k.pem');
      const crt = path.join(dir, 'c.pem');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          key,
          '-out',
          crt,
          '-days',
          '1',
          '-subj',
          '/CN=img.test',
          '-addext',
          'subjectAltName=DNS:img.test',
        ],
        { stdio: 'ignore' },
      );
      cert = readFileSync(crt, 'utf8');
      server = https.createServer({ key: readFileSync(key), cert }, (req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { location: 'https://img.test/a' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end('hello');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    it('连接到已校验的地址，并按原主机名校验证书', async () => {
      // img.test 在 DNS 中不存在：能连上说明使用的是固定地址
      const res = await requestPinned(
        new URL(`https://img.test:${port}/a`),
        { address: '127.0.0.1', family: 4 },
        { signal: new AbortController().signal, ca: cert },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(await res.text()).toBe('hello');
    });

    it('证书主机名不匹配时失败；3xx 原样返回由调用方拒绝', async () => {
      await expect(
        requestPinned(
          new URL(`https://other.test:${port}/a`),
          { address: '127.0.0.1', family: 4 },
          { signal: new AbortController().signal, ca: cert },
        ),
      ).rejects.toThrow();
      const res = await requestPinned(
        new URL(`https://img.test:${port}/redirect`),
        { address: '127.0.0.1', family: 4 },
        { signal: new AbortController().signal, ca: cert },
      );
      expect(res.status).toBe(302);
    });
  });
});
