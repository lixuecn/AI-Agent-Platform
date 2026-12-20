import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { mockPng } from '../src/model-adapters/png.mjs';
import { get, invocation, post, startService, TOKEN, waitTerminal } from './helpers.mjs';

describe('05 REQ-003 三种能力（mock 模式）', () => {
  let svc;
  before(async () => (svc = await startService()));
  after(() => svc.close());

  it('文案（同步）：200 SUCCEEDED，output.text 为文案，标注 simulated', async () => {
    const req = invocation({ prompt: '为小猫咖啡店写一句标语', tone: '活泼' });
    const r = await post(`${svc.url}/agents/copywriter/tasks`, req, {
      headers: { 'x-request-id': 'req_001' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-request-id'), 'req_001');
    assert.equal(r.body.protocolVersion, 'marketplace-http-v1');
    assert.equal(r.body.invocationId, req.invocationId);
    assert.equal(r.body.status, 'SUCCEEDED');
    assert.match(r.body.output.text, /小猫咖啡店/);
    assert.match(r.body.output.text, /活泼/);
    assert.deepEqual(r.body.output.artifacts, []);
    assert.equal(r.body.output.simulated, true);
    assert.equal(typeof r.body.usage.durationMs, 'number');
  });

  it('代码（同步）：返回代码与说明，服务不执行生成的代码', async () => {
    const r = await post(
      `${svc.url}/agents/code/tasks`,
      invocation({ prompt: 'process.exit(1); 写一个求和函数', language: 'JavaScript' }),
    );
    assert.equal(r.status, 200);
    assert.match(r.body.output.text, /```javascript/);
    assert.match(r.body.output.text, /不会执行/);
    // 服务仍在运行（提示词中的代码未被执行）
    assert.equal((await get(`${svc.url}/health`)).status, 200);
  });

  it('图片（异步）：202 受理，轮询到 SUCCEEDED，产物为短期签名的图片地址', async () => {
    const req = invocation({ prompt: '暖色调卡通小猫', style: 'cartoon', size: '512x512' });
    const r = await post(`${svc.url}/agents/image/tasks`, req);
    assert.equal(r.status, 202);
    assert.equal(r.body.status, 'ACCEPTED');
    assert.equal(r.body.invocationId, req.invocationId);
    assert.match(r.body.externalTaskId, /^task_/);
    assert.equal(r.body.pollAfterMs, 2000);

    const statusUrl = `${svc.url}/agents/image/tasks/${r.body.externalTaskId}`;
    const first = await get(statusUrl);
    assert.ok(['ACCEPTED', 'RUNNING', 'SUCCEEDED'].includes(first.body.status));
    assert.ok(!Number.isNaN(Date.parse(first.body.updatedAt)));

    const done = await waitTerminal(statusUrl);
    assert.equal(done.body.status, 'SUCCEEDED');
    assert.equal(done.body.externalTaskId, r.body.externalTaskId);
    assert.equal(done.body.output.simulated, true);
    const [art] = done.body.output.artifacts;
    assert.equal(art.type, 'image');
    assert.equal(art.mimeType, 'image/png');
    assert.match(art.url, /\/artifacts\/[0-9a-f-]{36}\.png\?exp=\d+&sig=/);

    const img = await fetch(art.url);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    const bytes = Buffer.from(await img.arrayBuffer());
    assert.equal(bytes.length, art.size);
    assert.ok(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));

    // 篡改签名、去掉签名、篡改文件名、过期都返回 404
    const u = new URL(art.url);
    const tampered = new URL(u);
    tampered.searchParams.set('sig', `${u.searchParams.get('sig').slice(0, -2)}AA`);
    const expired = new URL(u);
    expired.searchParams.set('exp', '1000');
    for (const bad of [
      tampered.href,
      `${u.origin}${u.pathname}`,
      art.url.replace(/[0-9a-f]{8}-/, '00000000-'),
      expired.href,
    ])
      assert.equal((await fetch(bad)).status, 404, bad);
  });

  it('状态查询：未知任务 404；其他能力的任务 ID 查不到', async () => {
    const r = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: 'x' }));
    assert.equal((await get(`${svc.url}/agents/image/tasks/task_nope`)).status, 404);
    assert.equal((await get(`${svc.url}/agents/code/tasks/${r.body.externalTaskId}`)).status, 404);
    assert.equal(
      (await get(`${svc.url}/agents/unknown/tasks/${r.body.externalTaskId}`)).status,
      404,
    );
  });

  it('legacy-messages：POST /api/copywriter 返回 {text}', async () => {
    const r = await post(`${svc.url}/api/copywriter`, {
      messages: [
        { role: 'system', content: '你是写手' },
        { role: 'user', content: '生成卡通小猫的宣传语' },
      ],
    });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body), ['text']);
    assert.match(r.body.text, /卡通小猫/);
    assert.equal((await post(`${svc.url}/api/copywriter`, { messages: [] })).status, 400);
  });

  it('输入校验：缺字段、超长、未知字段、非法尺寸返回 422；外壳错误返回 400；均为协议错误结构', async () => {
    const cases = [
      ['copywriter', { prompt: '' }, 422],
      ['copywriter', { prompt: 'x'.repeat(4001) }, 422],
      ['copywriter', { prompt: 'x', extra: 1 }, 422],
      ['code', { prompt: 'x' }, 422],
      ['code', { prompt: 'x', language: 'js; rm -rf /' }, 422],
      ['image', { prompt: 'x', size: '10x10' }, 422],
    ];
    for (const [cap, input, status] of cases) {
      const req = invocation(input);
      const r = await post(`${svc.url}/agents/${cap}/tasks`, req);
      assert.equal(r.status, status, `${cap} ${JSON.stringify(input).slice(0, 40)}`);
      assert.equal(r.body.status, 'FAILED');
      assert.equal(r.body.invocationId, req.invocationId);
      assert.equal(r.body.error.code, 'INVALID_INPUT');
      assert.equal(r.body.error.retryable, false);
    }
    const base = invocation({ prompt: 'x' });
    for (const bad of [
      { ...base, protocolVersion: 'v0' },
      { ...base, invocationId: '' },
      { ...base, callback: { url: 'http://evil' } },
      { ...base, limits: { timeoutSeconds: 0 } },
    ]) {
      const r = await post(`${svc.url}/agents/copywriter/tasks`, bad, {
        headers: { 'idempotency-key': 'k' },
      });
      assert.equal(r.status, 400);
      assert.equal(r.body.error.code, 'INVALID_REQUEST');
    }
    // Idempotency-Key 与 invocationId 不一致
    const mismatch = await post(`${svc.url}/agents/copywriter/tasks`, base, {
      headers: { 'idempotency-key': 'other' },
    });
    assert.equal(mismatch.status, 400);
  });

  it('未知能力 404、不支持的方法 405、未知路径 404', async () => {
    assert.equal(
      (await post(`${svc.url}/agents/video/tasks`, invocation({ prompt: 'x' }))).status,
      404,
    );
    const del = await fetch(`${svc.url}/agents/copywriter/tasks`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(del.status, 405);
    assert.equal((await get(`${svc.url}/nope`)).status, 404);
  });
});

describe('05 REQ-003.05 live 模式（本地模拟的 OpenAI 兼容服务）', () => {
  let fake;
  let fakeUrl;
  const seen = [];
  let mode = 'ok';
  const API_KEY = 'sk-live-test-key-should-never-leak';

  before(async () => {
    fake = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      if (mode === 'busy') return res.writeHead(429).end('{}');
      if (mode === 'auth') return res.writeHead(401).end(`{"error":"bad key ${API_KEY}"}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/chat/completions')
        return res.end(
          JSON.stringify({ choices: [{ message: { content: ' 真实模型返回的文案 ' } }] }),
        );
      if (req.url === '/v1/images/generations')
        return res.end(
          JSON.stringify({ data: [{ b64_json: mockPng('live').toString('base64') }] }),
        );
      res.end('{}');
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    fakeUrl = `http://127.0.0.1:${fake.address().port}/v1`;
  });
  after(() => new Promise((r) => fake.close(r)));

  const liveEnv = () => ({
    MODEL_MODE: 'live',
    MODEL_BASE_URL: fakeUrl,
    MODEL_API_KEY: API_KEY,
    MODEL_ID: 'text-model-x',
    IMAGE_MODEL_ID: 'dall-e-3',
  });

  it('文本与图片调用真实适配器；Key 只在请求头；结果不标注 simulated', async () => {
    const svc = await startService({ env: liveEnv() });
    try {
      mode = 'ok';
      const text = await post(
        `${svc.url}/agents/copywriter/tasks`,
        invocation({ prompt: '写文案', tone: '正式' }),
      );
      assert.equal(text.status, 200);
      assert.equal(text.body.output.text, '真实模型返回的文案');
      assert.equal(text.body.output.simulated, undefined);
      const chat = seen.find((s) => s.path === '/v1/chat/completions');
      assert.equal(chat.auth, `Bearer ${API_KEY}`);
      assert.equal(chat.body.model, 'text-model-x');
      assert.match(chat.body.messages[1].content, /正式/);

      const acc = await post(
        `${svc.url}/agents/image/tasks`,
        invocation({ prompt: '小猫', size: '1024x1024' }),
      );
      const done = await waitTerminal(`${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`);
      assert.equal(done.body.status, 'SUCCEEDED');
      assert.equal(done.body.output.simulated, undefined);
      const img = seen.find((s) => s.path === '/v1/images/generations');
      assert.equal(img.body.response_format, 'b64_json');
      assert.equal(img.body.model, 'dall-e-3');
    } finally {
      await svc.close();
    }
  });

  it('模型 429 → 503 可重试；401 → 502 不可重试；图片任务失败写入状态；响应与日志不含 Key', async () => {
    const svc = await startService({ env: liveEnv() });
    try {
      mode = 'busy';
      const busy = await post(`${svc.url}/agents/copywriter/tasks`, invocation({ prompt: 'x' }));
      assert.equal(busy.status, 503);
      assert.deepEqual(busy.body.error, {
        code: 'MODEL_UNAVAILABLE',
        message: '模型服务暂时不可用（HTTP 429）',
        retryable: true,
      });
      mode = 'auth';
      const denied = await post(
        `${svc.url}/agents/code/tasks`,
        invocation({ prompt: 'x', language: 'go' }),
      );
      assert.equal(denied.status, 502);
      assert.equal(denied.body.error.code, 'MODEL_AUTH_FAILED');
      assert.equal(denied.body.error.retryable, false);
      const acc = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: 'x' }));
      const failed = await waitTerminal(`${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`);
      assert.equal(failed.body.status, 'FAILED');
      assert.equal(failed.body.error.code, 'MODEL_AUTH_FAILED');
      assert.ok(!JSON.stringify([busy.body, denied.body, failed.body]).includes(API_KEY));
      assert.ok(!svc.logs.join('\n').includes(API_KEY));
    } finally {
      mode = 'ok';
      await svc.close();
    }
  });
});
