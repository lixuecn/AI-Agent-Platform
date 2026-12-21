import type { ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runInterfaceTest, SafeHttpClient, type InterfaceTestReport } from '../src';
import { PROVIDER_TOKEN, startProvider, targetFor } from './provider';

let provider: { url: string; child: ChildProcess };
beforeAll(async () => {
  provider = await startProvider();
}, 20_000);
afterAll(() => {
  provider?.child.kill('SIGTERM');
});

const client = new SafeHttpClient({ policy: { allowInsecure: true } });
const statusOf = (r: InterfaceTestReport) =>
  Object.fromEntries(r.items.map((i) => [i.id, i.status]));

describe('09 REQ-004 接口测试（对 05 示例服务）', () => {
  it('同步服务 contract 测试全部通过，结果标注模拟；摘要中没有凭据', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(provider.url),
      healthUrl: `${provider.url}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '为咖啡店写一句标语' },
      mode: 'contract',
    });
    expect(r.items.filter((i) => i.status === 'failed')).toEqual([]);
    expect(r.passed).toBe(true);
    expect(r.simulated).toBe(true);
    expect(statusOf(r)).toMatchObject({
      health: 'passed',
      'auth.missing': 'passed',
      'auth.invalid': 'passed',
      'input.schema': 'passed',
      execute: 'passed',
      timeout: 'passed',
      'output.schema': 'passed',
      'idempotency.replay': 'passed',
      'idempotency.conflict': 'passed',
      'error.structure': 'passed',
    });
    expect(JSON.stringify(r)).not.toContain(PROVIDER_TOKEN);
  });

  it('异步服务：受理、重复受理同一任务、轮询到终态、不存在的任务 404', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(provider.url, {
        executionMode: 'async',
        executeUrl: `${provider.url}/agents/image/tasks`,
        statusUrlTemplate: `${provider.url}/agents/image/tasks/{externalTaskId}`,
        timeoutSeconds: 60,
      }),
      healthUrl: `${provider.url}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '暖色调卡通小猫' },
      mode: 'contract',
    });
    expect(r.items.filter((i) => i.status === 'failed')).toEqual([]);
    expect(statusOf(r)).toMatchObject({
      execute: 'passed',
      'async.status': 'passed',
      'idempotency.replay': 'passed',
      'async.not_found': 'passed',
    });
  });

  it('legacy-messages：不适用的检查标为跳过，整体通过', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(provider.url, {
        protocolVersion: 'legacy-messages',
        executeUrl: `${provider.url}/api/copywriter`,
      }),
      healthUrl: `${provider.url}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '写一句问候' },
      mode: 'contract',
    });
    expect(r.passed).toBe(true);
    expect(statusOf(r)).toMatchObject({ execute: 'passed', 'idempotency.replay': 'skipped' });
  });

  it('平台保存的凭据错误（AT-06）：调用鉴权失败，测试不通过；失败说明不含凭据', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(provider.url),
      healthUrl: `${provider.url}/health`,
      token: 'wrong-but-long-token-000000',
      input: { prompt: '标语' },
      mode: 'contract',
    });
    expect(r.passed).toBe(false);
    expect(statusOf(r).execute).toBe('failed');
    expect(r.items.find((i) => i.id === 'execute')?.detail).toContain('AGENT_AUTH_FAILED');
    expect(JSON.stringify(r)).not.toContain('wrong-but-long-token');
  });

  it('样例输入不符合 inputSchema：不调用，测试不通过；sample 模式只做调用相关检查', async () => {
    const bad = await runInterfaceTest({
      client,
      target: targetFor(provider.url),
      healthUrl: `${provider.url}/health`,
      token: PROVIDER_TOKEN,
      input: { text: 'x' },
      mode: 'sample',
    });
    expect(bad.passed).toBe(false);
    expect(statusOf(bad)).toEqual({
      'input.schema': 'failed',
      execute: 'skipped',
      timeout: 'skipped',
      'output.schema': 'skipped',
    });
  });
});

describe('09 REQ-004 接口测试（不合规的服务）', () => {
  let server: http.Server;
  let base: string;
  let slowHits = 0;
  beforeAll(async () => {
    // 接受任何凭据、健康接口格式不对、非法请求返回 500
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c: Buffer) => (data += c.toString()));
      req.on('end', () => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (req.url === '/slow') {
          slowHits += 1;
          const t = setTimeout(() => res.end('{}'), 2000);
          res.on('close', () => clearTimeout(t));
          return;
        }
        const body = JSON.parse(data) as { invocationId: string; input: unknown };
        if (typeof body.input !== 'object') {
          res.writeHead(500);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocolVersion: 'marketplace-http-v1',
            invocationId: body.invocationId,
            status: 'SUCCEEDED',
            output: { text: String(Math.random()), artifacts: [] },
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('鉴权、健康、幂等、错误结构不合规时逐项失败', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(base, { executeUrl: `${base}/run` }),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: 'x' },
      mode: 'contract',
    });
    expect(r.passed).toBe(false);
    expect(statusOf(r)).toMatchObject({
      health: 'failed',
      'auth.missing': 'failed',
      'auth.invalid': 'failed',
      execute: 'passed',
      'idempotency.replay': 'failed',
      'idempotency.conflict': 'failed',
      'error.structure': 'failed',
    });
  });

  it('总时限用尽后剩余检查判为失败', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(base, { executeUrl: `${base}/run` }),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: 'x' },
      mode: 'contract',
      budgetMs: 1,
    });
    await new Promise((res) => setTimeout(res, 5));
    expect(r.passed).toBe(false);
    expect(r.items.some((i) => i.detail === '超出测试时限')).toBe(true);
  });

  it('CR：总截止信号约束实际调用，慢服务在时限到达时被中止，不会再发起重放', async () => {
    const t0 = Date.now();
    const r = await runInterfaceTest({
      client,
      target: targetFor(base, { executeUrl: `${base}/slow`, timeoutSeconds: 120 }),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: 'x' },
      mode: 'sample',
      budgetMs: 300,
    });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.passed).toBe(false);
    expect(statusOf(r)).toMatchObject({ execute: 'failed', timeout: 'failed' });
    expect(slowHits).toBe(1);
  });
});

describe('09 REQ-004 接口测试：幂等冲突输入（CR）', () => {
  const limited = (prop: Record<string, unknown>) => ({
    type: 'object',
    required: ['prompt'],
    properties: { prompt: { type: 'string', ...prop } },
    additionalProperties: false,
  });

  it('样例值已达 maxLength 时仍构造出合法的不同输入并检查 409', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(provider.url, { inputSchema: limited({ maxLength: 2 }) }),
      healthUrl: `${provider.url}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '标语' },
      mode: 'contract',
    });
    expect(statusOf(r)['idempotency.conflict']).toBe('passed');
    expect(r.passed).toBe(true);
  });

  it('无法构造第二份合法输入时标为不适用，而不是归咎服务方', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(provider.url, { inputSchema: limited({ enum: ['标语'] }) }),
      healthUrl: `${provider.url}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '标语' },
      mode: 'contract',
    });
    expect(statusOf(r)['idempotency.conflict']).toBe('skipped');
    expect(r.passed).toBe(true);
  });
});

describe('09 REQ-004 接口测试：幂等冲突判定（CR 第 2 轮）', () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    // 合规的幂等与错误结构，但冲突时只返回空正文 409
    const seen = new Map<string, string>();
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c: Buffer) => (data += c.toString()));
      req.on('end', () => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"status":"ok","protocolVersion":"marketplace-http-v1"}');
          return;
        }
        if (req.headers.authorization !== `Bearer ${PROVIDER_TOKEN}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(
            '{"invocationId":null,"status":"FAILED","error":{"code":"UNAUTHORIZED","message":"no","retryable":false}}',
          );
          return;
        }
        const body = JSON.parse(data) as { invocationId: string; input: unknown };
        if (typeof body.input !== 'object') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              invocationId: body.invocationId,
              status: 'FAILED',
              error: { code: 'INPUT_INVALID', message: 'bad', retryable: false },
            }),
          );
          return;
        }
        const key = String(req.headers['idempotency-key']);
        const input = JSON.stringify(body.input);
        if (seen.has(key) && seen.get(key) !== input) {
          res.writeHead(409);
          res.end();
          return;
        }
        seen.set(key, input);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocolVersion: 'marketplace-http-v1',
            invocationId: body.invocationId,
            status: 'SUCCEEDED',
            output: { text: 'ok', artifacts: [] },
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('409 没有协议错误结构时冲突检查失败', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(base, { executeUrl: `${base}/run` }),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '标语' },
      mode: 'contract',
    });
    expect(statusOf(r)).toMatchObject({
      'idempotency.replay': 'passed',
      'idempotency.conflict': 'failed',
    });
    expect(r.items.find((i) => i.id === 'idempotency.conflict')?.detail).toContain('协议错误结构');
  });

  it('对象枚举只有一个值时不会把等价输入当作冲突输入（标为不适用）', async () => {
    const r = await runInterfaceTest({
      client,
      target: targetFor(base, {
        executeUrl: `${base}/run`,
        inputSchema: {
          type: 'object',
          required: ['settings'],
          properties: { settings: { enum: [{ color: 'blue', size: 1 }] } },
        },
      }),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { settings: { size: 1, color: 'blue' } },
      mode: 'contract',
    });
    expect(statusOf(r)['idempotency.conflict']).toBe('skipped');
  });
});
