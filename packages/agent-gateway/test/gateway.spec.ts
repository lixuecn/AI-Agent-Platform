import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentGateway,
  parseRetryAfter,
  redactText,
  redactValue,
  SafeHttpClient,
  type GatewayTarget,
  type InvocationFailure,
} from '../src';
import { invokeParams, targetFor, tokenResolver } from './provider';

const TOKEN = 'svc-secret-token-ABCDEF0123456789';

interface Reply {
  status: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}
let reply: (req: { url: string; body: unknown }) => Reply;
let last: { url: string; method: string; headers: http.IncomingHttpHeaders; body: string };
let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => {
      last = { url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: data };
      const parsed = data ? (JSON.parse(data) as unknown) : undefined;
      const r = reply({ url: req.url ?? '', body: parsed });
      res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
      res.end(r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  reply = () => ({ status: 500 });
});

const gw = () =>
  new AgentGateway({
    client: new SafeHttpClient({ policy: { allowInsecure: true } }),
    credentials: tokenResolver(TOKEN),
  });
const invocationIdOf = (body: unknown) => (body as { invocationId: string }).invocationId;
const okResult = (body: unknown, output: unknown = { text: 'hi', artifacts: [] }) => ({
  status: 200,
  body: {
    protocolVersion: 'marketplace-http-v1',
    invocationId: invocationIdOf(body),
    status: 'SUCCEEDED',
    output,
  },
});

async function failOf(target: GatewayTarget = targetFor(base)): Promise<InvocationFailure> {
  const out = await gw().invoke(invokeParams(target, { prompt: 'x' }));
  expect(out.kind).toBe('failed');
  return out as InvocationFailure;
}

describe('09 REQ-002 请求构造', () => {
  it('请求头含 Bearer、Idempotency-Key、X-Request-Id、Content-Type；不带 Cookie；请求体只有协议字段', async () => {
    reply = ({ body }) => okResult(body);
    const p = invokeParams(targetFor(base), { prompt: '标语' });
    expect((await gw().invoke(p)).kind).toBe('succeeded');
    expect(last.method).toBe('POST');
    expect(last.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(last.headers['idempotency-key']).toBe(p.idempotencyKey);
    expect(last.headers['x-request-id']).toBe(p.requestId);
    expect(last.headers['content-type']).toBe('application/json');
    expect(last.headers.cookie).toBeUndefined();
    const body = JSON.parse(last.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      [
        'agentVersion',
        'attachments',
        'callback',
        'input',
        'invocationId',
        'jobId',
        'limits',
        'nodeId',
        'protocolVersion',
        'runId',
      ].sort(),
    );
    expect(last.body).not.toContain(TOKEN);
    expect(body.callback).toBeNull();
  });

  it('状态查询只用注册模板并编码 externalTaskId；忽略响应中的地址', async () => {
    const target = targetFor(base, {
      executionMode: 'async',
      statusUrlTemplate: `${base}/tasks/{externalTaskId}`,
    });
    reply = () => ({
      status: 200,
      body: {
        protocolVersion: 'marketplace-http-v1',
        invocationId: 'inv_s',
        externalTaskId: '../admin?x=1',
        status: 'RUNNING',
        updatedAt: new Date().toISOString(),
        statusUrl: 'http://169.254.169.254/',
      },
    });
    const s = await gw().queryStatus({
      target,
      invocationId: 'inv_s',
      externalTaskId: '../admin?x=1',
      requestId: 'r1',
    });
    expect(s).toEqual({ kind: 'running', status: 'RUNNING' });
    expect(last.url).toBe('/tasks/..%2Fadmin%3Fx%3D1');
  });
});

describe('09 REQ-002 响应校验（AT-07、AT-13）', () => {
  it.each<[string, (body: unknown) => Reply, string]>([
    ['200 不是 JSON', () => ({ status: 200, raw: '<html>' }), 'AGENT_PROTOCOL_ERROR'],
    [
      '200 invocationId 不一致',
      (b) => okResult({ invocationId: `${invocationIdOf(b)}x` }),
      'AGENT_PROTOCOL_ERROR',
    ],
    [
      '200 缺少 output',
      (b) => ({
        status: 200,
        body: {
          protocolVersion: 'marketplace-http-v1',
          invocationId: invocationIdOf(b),
          status: 'SUCCEEDED',
        },
      }),
      'AGENT_PROTOCOL_ERROR',
    ],
    [
      '200 输出不符合 outputSchema',
      (b) => okResult(b, { text: 1, artifacts: [] }),
      'AGENT_PROTOCOL_ERROR',
    ],
    [
      '200 产物类型不允许',
      (b) =>
        okResult(b, {
          text: 'x',
          artifacts: [{ type: 'file', mimeType: 'application/pdf', url: 'https://x.test/a.pdf' }],
        }),
      'AGENT_OUTPUT_INVALID',
    ],
    [
      '同步模式返回 202',
      (b) => ({
        status: 202,
        body: {
          protocolVersion: 'marketplace-http-v1',
          invocationId: invocationIdOf(b),
          externalTaskId: 't',
          status: 'ACCEPTED',
        },
      }),
      'AGENT_PROTOCOL_ERROR',
    ],
    ['201 协议外状态码', () => ({ status: 201, body: {} }), 'AGENT_PROTOCOL_ERROR'],
  ])('%s → 协议错误（可能已执行）', async (_name, fn, code) => {
    reply = ({ body }) => fn(body);
    const f = await failOf(targetFor(base, { allowedArtifactTypes: ['text', 'image'] }));
    expect(f).toMatchObject({ class: 'PROTOCOL_ERROR', code, mayHaveExecuted: true });
  });

  it('outputSchema 自定义约束生效；pollAfterMs 夹在 1–60 秒', async () => {
    reply = ({ body }) => okResult(body, { text: 'short', artifacts: [] });
    const strict = targetFor(base, {
      outputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 10 } } },
    });
    expect((await failOf(strict)).code).toBe('AGENT_OUTPUT_INVALID');
    const asyncTarget = targetFor(base, { executionMode: 'async' });
    for (const [given, expected] of [
      [0, 1000],
      [9_999_999, 60_000],
      [undefined, 3000],
    ] as const) {
      reply = ({ body }) => ({
        status: 202,
        body: {
          protocolVersion: 'marketplace-http-v1',
          invocationId: invocationIdOf(body),
          externalTaskId: 'task_1',
          status: 'ACCEPTED',
          ...(given === undefined ? {} : { pollAfterMs: Math.min(given, 3_600_000) }),
        },
      });
      const out = await gw().invoke(invokeParams(asyncTarget, { prompt: 'x' }));
      expect(out).toMatchObject({ kind: 'accepted', pollAfterMs: expected });
    }
  });
});

describe('09 REQ-003 错误分类（PRD §8.7）', () => {
  it.each<[number, string, string, boolean]>([
    [400, 'FAILED_PERMANENT', 'AGENT_INPUT_REJECTED', false],
    [422, 'FAILED_PERMANENT', 'AGENT_INPUT_REJECTED', false],
    [401, 'FAILED_PERMANENT', 'AGENT_AUTH_FAILED', false],
    [403, 'FAILED_PERMANENT', 'AGENT_AUTH_FAILED', false],
    [404, 'FAILED_PERMANENT', 'AGENT_ENDPOINT_GONE', false],
    [410, 'FAILED_PERMANENT', 'AGENT_ENDPOINT_GONE', false],
    [409, 'CONFLICT', 'IDEMPOTENCY_CONFLICT', false],
    [429, 'RETRYABLE', 'AGENT_RATE_LIMITED', true],
    [503, 'RETRYABLE', 'AGENT_UNAVAILABLE', true],
    [500, 'UNKNOWN', 'AGENT_SERVER_ERROR', true],
    [502, 'UNKNOWN', 'AGENT_SERVER_ERROR', true],
    [405, 'FAILED_PERMANENT', 'AGENT_REQUEST_REJECTED', false],
  ])('HTTP %i → %s / %s（可能已执行 %s）', async (status, cls, code, may) => {
    reply = () => ({ status });
    const f = await failOf();
    expect(f).toMatchObject({ class: cls, code, mayHaveExecuted: may, httpStatus: status });
    if (status === 401 || status === 403) expect(f.credentialAlert).toBe(true);
    expect(f.autoRetry).toBe(cls === 'RETRYABLE' || cls === 'UNKNOWN');
  });

  it('429/503 带 Retry-After；retryable 不能证明未受理，只有幂等服务才自动同键重试（CR）', async () => {
    reply = () => ({ status: 429, headers: { 'retry-after': '7' } });
    expect(await failOf()).toMatchObject({ retryAfterMs: 7000, mayHaveExecuted: true });
    reply = () => ({
      status: 503,
      body: {
        invocationId: null,
        status: 'FAILED',
        error: { code: 'OVERLOADED', message: '忙', retryable: true },
      },
    });
    expect(await failOf()).toMatchObject({
      mayHaveExecuted: true,
      autoRetry: true,
      agentError: { code: 'OVERLOADED' },
    });
    expect(await failOf(targetFor(base, { idempotencySupported: false }))).toMatchObject({
      mayHaveExecuted: true,
      autoRetry: false,
    });
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(3000);
    expect(parseRetryAfter('abc')).toBeUndefined();
    expect(parseRetryAfter('999999')).toBe(3_600_000);
  });

  it('legacy-messages 不支持幂等：5xx 与可能已执行的 429 都不自动重试（AT-08）', async () => {
    const legacy = targetFor(base, {
      protocolVersion: 'legacy-messages',
      idempotencySupported: true,
    });
    reply = () => ({ status: 500 });
    expect(await failOf(legacy)).toMatchObject({ class: 'UNKNOWN', autoRetry: false });
    reply = () => ({ status: 429 });
    expect(await failOf(legacy)).toMatchObject({
      class: 'RETRYABLE',
      mayHaveExecuted: true,
      autoRetry: false,
    });
    reply = () => ({ status: 200, body: { text: 1 } });
    expect(await failOf(legacy)).toMatchObject({ class: 'PROTOCOL_ERROR' });
  });

  it('服务方错误消息中的凭据与疑似密钥被脱敏并截断', async () => {
    reply = () => ({
      status: 422,
      body: {
        invocationId: null,
        status: 'FAILED',
        error: {
          code: 'BAD_INPUT',
          message: `token ${TOKEN} key sk-abcdefghijklmnop0123 Bearer xyz.abc ${'a1b2'.repeat(10)} ${'长'.repeat(400)}`,
          retryable: false,
        },
      },
    });
    const f = await failOf();
    const msg = f.agentError!.message;
    expect(msg).not.toContain(TOKEN);
    expect(msg).not.toContain('sk-abcdefghijklmnop0123');
    expect(msg).not.toContain('xyz.abc');
    expect(msg).not.toContain('a1b2a1b2a1b2');
    expect(msg.length).toBeLessThanOrEqual(301);
    expect(redactText('plain message')).toBe('plain message');
  });

  it('CR：结构化摘要的键名回显凭据时也被脱敏', () => {
    const short = 'tok-123'; // 短于通用规则的长度阈值，只能靠已知凭据匹配
    const out = redactValue(
      { usage: { [short]: 1, [`Bearer ${short}`]: 2, nested: [{ [short]: short }] } },
      [short],
    );
    expect(JSON.stringify(out)).not.toContain(short);
  });

  it('网络层：连接失败未发出 → 可重试；出站地址被拒绝 → 不可重试', async () => {
    const down = await failOf(targetFor('http://127.0.0.1:1'));
    expect(down).toMatchObject({
      class: 'RETRYABLE',
      code: 'AGENT_UNREACHABLE',
      mayHaveExecuted: false,
    });
    const blocked = await failOf(targetFor('http://169.254.169.254'));
    expect(blocked).toMatchObject({ class: 'FAILED_PERMANENT', code: 'OUTBOUND_BLOCKED' });
  });

  it('状态查询：任务 FAILED → AGENT_TASK_FAILED；未知状态 → 协议错误；查询网络失败按可重试处理', async () => {
    const target = targetFor(base, {
      executionMode: 'async',
      statusUrlTemplate: `${base}/t/{externalTaskId}`,
    });
    const q = () =>
      gw().queryStatus({ target, invocationId: 'inv', externalTaskId: 't1', requestId: 'r' });
    const status = (s: Record<string, unknown>) => ({
      status: 200,
      body: {
        protocolVersion: 'marketplace-http-v1',
        invocationId: 'inv',
        externalTaskId: 't1',
        updatedAt: new Date().toISOString(),
        ...s,
      },
    });
    reply = () =>
      status({
        status: 'FAILED',
        error: { code: 'MODEL_ERROR', message: '失败', retryable: false },
      });
    expect(await q()).toMatchObject({
      kind: 'failed',
      code: 'AGENT_TASK_FAILED',
      agentError: { code: 'MODEL_ERROR' },
    });
    reply = () => status({ status: 'PAUSED' });
    expect(await q()).toMatchObject({ kind: 'failed', class: 'PROTOCOL_ERROR' });
    reply = () => status({ status: 'RUNNING', externalTaskId: 'other' });
    expect(await q()).toMatchObject({ kind: 'failed', class: 'PROTOCOL_ERROR' });
    const down = await gw().queryStatus({
      target: { ...target, statusUrlTemplate: 'http://127.0.0.1:1/{externalTaskId}' },
      invocationId: 'inv',
      externalTaskId: 't1',
      requestId: 'r',
    });
    expect(down).toMatchObject({ kind: 'failed', class: 'RETRYABLE', autoRetry: true });
  });
});

describe('09 CR：运行时 Schema 正则安全', () => {
  it('冻结的 Schema 含灾难性回溯 pattern 时拒绝编译，不执行正则', async () => {
    const { schemaIssues } = await import('../src/schema');
    const schema = { type: 'object', properties: { p: { type: 'string', pattern: '^(a+)+$' } } };
    const t0 = Date.now();
    const issues = schemaIssues(schema, { p: `${'a'.repeat(40)}!` });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(issues[0]).toContain('Schema 无法编译');
    expect(
      schemaIssues(
        { type: 'object', properties: { p: { type: 'string', pattern: '^[a-z]+$' } } },
        { p: 'abc' },
      ),
    ).toEqual([]);
  });
});

describe('09 CR 第 2 轮：运行时 Schema 执行安全', () => {
  it('自引用 Schema 不抛异常，返回明确失败', async () => {
    const { schemaIssues } = await import('../src/schema');
    const issues = schemaIssues({ type: 'object', $ref: '#' }, {});
    expect(issues[0]).toContain('循环引用');
  });

  it('多项式回溯的 pattern 在时限内被中断；固定次数分组正常校验', async () => {
    const { schemaIssues, SCHEMA_REGEX_BUDGET_MS } = await import('../src/schema');
    const schema = { type: 'object', properties: { p: { type: 'string', pattern: '^a+a+a+$' } } };
    const t0 = Date.now();
    const issues = schemaIssues(schema, { p: `${'a'.repeat(5000)}!` });
    expect(Date.now() - t0).toBeLessThan(SCHEMA_REGEX_BUDGET_MS + 300);
    expect(issues[0]).toContain('超时');
    const date = {
      type: 'object',
      properties: { d: { type: 'string', pattern: '^([0-9]{2}-){2}[0-9]{4}$' } },
    };
    expect(schemaIssues(date, { d: '01-01-2020' })).toEqual([]);
    expect(schemaIssues(date, { d: '1-1-2020' })).toHaveLength(1);
  });
});

describe('09 CR 第 2 轮：自定义正则引擎', () => {
  it('不同 pattern 各自生效，不会串用先编译的正则', async () => {
    const { schemaIssues } = await import('../src/schema');
    const s = (pattern: string) => ({
      type: 'object',
      properties: { p: { type: 'string', pattern } },
    });
    expect(schemaIssues(s('^a+$'), { p: 'aaa' })).toEqual([]);
    expect(schemaIssues(s('^a+$'), { p: 'b' })).toHaveLength(1);
    expect(schemaIssues(s('^b+$'), { p: 'b' })).toEqual([]);
    expect(schemaIssues(s('^b+$'), { p: 'a' })).toHaveLength(1);
  });
});
