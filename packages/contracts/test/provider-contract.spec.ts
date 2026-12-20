import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_EXAMPLES } from '../src/agent-protocol';
import { runProviderContract } from '../src/provider-contract';

const TOKEN = 'contract-test-token-0123456789';
const serviceEntry = path.resolve(
  import.meta.dirname,
  '../../../agent-provider-service/src/server.mjs',
);

/** 以子进程启动独立示例服务（与 Docker 中同样的入口），从日志中读取实际端口。 */
async function startProvider(): Promise<{ url: string; child: ChildProcess }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serviceEntry], {
    env: {
      PATH: process.env.PATH,
      AGENT_SERVICE_TOKEN: TOKEN,
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: mkdtempSync(path.join(os.tmpdir(), 'provider-contract-')),
      MOCK_IMAGE_DELAY_MS: '200',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /"msg":"listening".*?"port":(\d+)/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    child.once('exit', (code) => reject(new Error(`provider exited ${code}`)));
  });
  return { url: `http://127.0.0.1:${port}`, child };
}

describe('05 REQ-006 契约测试工具', () => {
  describe('对独立示例服务', () => {
    let provider: { url: string; child: ChildProcess };
    beforeAll(async () => {
      provider = await startProvider();
    }, 20_000);
    afterAll(() => {
      provider?.child.kill('SIGTERM');
    });

    it('本地测试模式（允许 http 产物地址）下全部检查通过', async () => {
      const results = await runProviderContract({
        baseUrl: provider.url,
        token: TOKEN,
        allowInsecureUrls: true,
        pollTimeoutMs: 10_000,
      });
      expect(results.filter((r) => !r.ok)).toEqual([]);
      expect(results.map((r) => r.id)).toEqual([
        'health',
        'auth.missing',
        'auth.invalid',
        'sync.success',
        'sync.replay',
        'idempotency.conflict',
        'async.accepted',
        'async.replay',
        'async.status',
        'async.not_found',
        'error.structure',
      ]);
    }, 30_000);

    it('严格模式拒绝 http 产物地址；错误 Token 时同步检查失败', async () => {
      // baseUrl 为 https，请求经 fetchImpl 转发到本地 http 服务：产物地址仍是 http，严格模式应拒绝
      const forward = ((input: string | URL | Request, init?: RequestInit) =>
        fetch(String(input).replace('https://provider.test', provider.url), init)) as typeof fetch;
      const strict = await runProviderContract({
        baseUrl: 'https://provider.test',
        token: TOKEN,
        pollTimeoutMs: 10_000,
        fetchImpl: forward,
      });
      expect(strict.find((r) => r.id === 'sync.success')?.ok).toBe(true);
      const status = strict.find((r) => r.id === 'async.status');
      expect(status?.ok).toBe(false);
      expect(status?.detail).toMatch(/url/);

      const wrong = await runProviderContract({
        baseUrl: provider.url,
        token: 'not-the-token-0123456789',
        asyncCapability: null,
        allowInsecureUrls: true,
      });
      expect(wrong.find((r) => r.id === 'sync.success')).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/HTTP 200.*401/),
      });
      expect(wrong.find((r) => r.id === 'sync.replay')).toMatchObject({ ok: false, skipped: true });
      expect(wrong.some((r) => r.id.startsWith('async'))).toBe(false);
    }, 30_000);
  });

  describe('对故意违反协议的桩服务', () => {
    let stub: Server;
    let url = '';
    beforeAll(async () => {
      stub = createServer((req, res) => {
        const send = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        req.resume();
        req.on('end', () => {
          // 健康缺 protocolVersion；不校验 Token；同步状态非法；异步返回 200 且无 externalTaskId；错误无结构
          if (req.url === '/health') return send(200, { status: 'ok' });
          if (req.url === '/agents/copywriter/tasks') {
            if (!req.headers.authorization) return send(200, { ok: true });
            return send(200, { ...PROTOCOL_EXAMPLES.syncResult, status: 'DONE' });
          }
          if (req.url === '/agents/image/tasks') return send(200, { status: 'ACCEPTED' });
          send(500, 'boom');
        });
      });
      await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
      url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => stub.close(() => r())));

    it('逐项报告具体失败原因', async () => {
      const results = await runProviderContract({
        baseUrl: url,
        token: TOKEN,
        allowInsecureUrls: true,
        pollTimeoutMs: 1000,
      });
      const byId = Object.fromEntries(results.map((r) => [r.id, r]));
      expect(byId.health).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/protocolVersion/),
      });
      expect(byId['auth.missing']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/401.*200/),
      });
      expect(byId['sync.success']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/status/),
      });
      expect(byId['sync.replay']?.skipped).toBe(true);
      expect(byId['async.accepted']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/202.*200/),
      });
      expect(byId['async.status']?.skipped).toBe(true);
      expect(byId['async.not_found']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/404.*500/),
      });
      expect(byId['error.structure']).toMatchObject({ ok: false });
      expect(results.every((r) => !r.ok)).toBe(true);
    });

    it('拒绝非 http(s)、带凭据或未显式允许的 http baseUrl，且不发出任何请求', async () => {
      const spy = vi.fn(fetch);
      const run = (baseUrl: string, allowInsecureUrls?: boolean) =>
        runProviderContract({ baseUrl, token: TOKEN, allowInsecureUrls, fetchImpl: spy });
      await expect(run('file:///etc')).rejects.toThrow(/http/);
      await expect(run('https://u:p@x.example.com')).rejects.toThrow(/用户名/);
      await expect(run(url)).rejects.toThrow(/https/);
      await expect(run('http://agent.example.com', true)).rejects.toThrow(/本地开发地址/);
      await expect(run('http://8.8.8.8:3005', true)).rejects.toThrow(/本地开发地址/);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('对细微违规的桩服务（重放与凭据回显）', () => {
    let stub: Server;
    let url = '';
    const tasks = new Map<string, number>();
    beforeAll(async () => {
      let n = 0;
      stub = createServer((req, res) => {
        let raw = '';
        req.on('data', (d: Buffer) => (raw += d.toString()));
        req.on('end', () => {
          const send = (status: number, body: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };
          const body = raw ? (JSON.parse(raw) as { invocationId: string }) : undefined;
          if (req.url === '/health') return send(200, PROTOCOL_EXAMPLES.health);
          if (req.headers.authorization !== `Bearer ${TOKEN}`)
            return send(401, {
              invocationId: null,
              status: 'FAILED',
              error: { code: 'UNAUTHORIZED', message: 'no', retryable: false },
            });
          if (req.url === '/agents/copywriter/tasks') {
            n += 1;
            // 第二次（重放）返回错误的 invocationId；输入错误时回显凭据
            if ((body as { input?: { prompt?: string } }).input?.prompt === '')
              return send(422, {
                invocationId: body!.invocationId,
                status: 'FAILED',
                error: {
                  code: 'INVALID_INPUT',
                  message: `bad input, got ${req.headers.authorization}`,
                  retryable: true,
                },
              });
            return send(200, {
              ...PROTOCOL_EXAMPLES.syncResult,
              invocationId: n === 2 ? 'someone_else' : body!.invocationId,
              output: { text: 'same', artifacts: [] },
            });
          }
          if (req.url === '/agents/image/tasks') {
            const id = body!.invocationId;
            if (tasks.has(id)) return send(200, { externalTaskId: `t${tasks.get(id)}` });
            tasks.set(id, tasks.size);
            return send(202, {
              ...PROTOCOL_EXAMPLES.asyncAccepted,
              invocationId: id,
              externalTaskId: `t${tasks.get(id)}`,
            });
          }
          const m = /^\/agents\/image\/tasks\/(t\d+)$/.exec(req.url ?? '');
          const inv = m ? [...tasks].find(([, v]) => `t${v}` === m[1])?.[0] : undefined;
          if (inv)
            return send(200, {
              ...PROTOCOL_EXAMPLES.taskStatusRunning,
              invocationId: inv,
              externalTaskId: m![1],
              status: 'FAILED',
              error: {
                code: 'MODEL_AUTH_FAILED',
                message: `upstream said ${req.headers.authorization}`,
                retryable: false,
              },
            });
          send(404, {
            invocationId: null,
            status: 'FAILED',
            error: { code: 'NOT_FOUND', message: 'x', retryable: false },
          });
        });
      });
      await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
      url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => stub.close(() => r())));

    it('重放的 invocationId 错误、重复受理不是 202 受理结构时判为失败；结果说明不含凭据', async () => {
      const results = await runProviderContract({
        baseUrl: url,
        token: TOKEN,
        allowInsecureUrls: true,
        pollTimeoutMs: 500,
      });
      const byId = Object.fromEntries(results.map((r) => [r.id, r]));
      expect(byId['sync.success']?.ok).toBe(true);
      expect(byId['sync.replay']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/invocationId/),
      });
      expect(byId['async.accepted']?.ok).toBe(true);
      expect(byId['async.replay']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/202.*200/),
      });
      expect(byId['error.structure']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/可重试/),
      });
      expect(byId['async.status']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/Bearer \[REDACTED\]/),
      });
      expect(JSON.stringify(results)).not.toContain(TOKEN);
    });
  });

  describe('响应大小与轮询时限', () => {
    let stub: Server;
    let url = '';
    beforeAll(async () => {
      stub = createServer((req, res) => {
        let raw = '';
        req.on('data', (d: Buffer) => (raw += d.toString()));
        req.on('end', () => {
          const send = (status: number, body: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };
          if (req.url === '/health') {
            // 无 Content-Length 的超大响应
            res.writeHead(200, { 'content-type': 'application/json' });
            const chunk = Buffer.alloc(1024 * 1024, 32);
            let sent = 0;
            const pump = () => {
              while (sent < 64) {
                sent += 1;
                if (!res.write(chunk)) return res.once('drain', pump);
              }
              res.end();
            };
            return pump();
          }
          if (req.url === '/agents/image/tasks') {
            const { invocationId } = JSON.parse(raw) as { invocationId: string };
            return send(202, {
              ...PROTOCOL_EXAMPLES.asyncAccepted,
              invocationId,
              externalTaskId: `slow_${invocationId}`,
            });
          }
          const m = /^\/agents\/image\/tasks\/slow_(.+)$/.exec(req.url ?? '');
          if (m)
            // 1.5 秒后才返回成功：超过 1 秒的轮询时限
            return setTimeout(
              () =>
                send(200, {
                  ...PROTOCOL_EXAMPLES.taskStatusRunning,
                  invocationId: m[1],
                  externalTaskId: `slow_${m[1]}`,
                  status: 'SUCCEEDED',
                  output: { text: '', artifacts: [] },
                }),
              1500,
            ).unref();
          send(404, {
            invocationId: null,
            status: 'FAILED',
            error: { code: 'NOT_FOUND', message: 'x', retryable: false },
          });
        });
      });
      await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
      url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    });
    afterAll(() => {
      stub.closeAllConnections();
      return new Promise<void>((r) => stub.close(() => r()));
    });

    it('超大响应在上限处中止并判为失败；晚于轮询时限的终态不算通过', async () => {
      const results = await runProviderContract({
        baseUrl: url,
        token: TOKEN,
        allowInsecureUrls: true,
        pollTimeoutMs: 1000,
        maxResponseBytes: 1024 * 1024,
      });
      const byId = Object.fromEntries(results.map((r) => [r.id, r]));
      expect(byId.health).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/超过 1048576 字节/),
      });
      expect(byId['async.accepted']?.ok).toBe(true);
      expect(byId['async.status']).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/轮询超时|请求失败/),
      });
    }, 15_000);
  });
});
