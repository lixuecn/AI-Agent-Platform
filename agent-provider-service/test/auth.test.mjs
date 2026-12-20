import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { checkBearer } from '../src/auth/bearer.mjs';
import { ConfigError, loadConfig } from '../src/config.mjs';
import { get, invocation, post, startService, TOKEN } from './helpers.mjs';

describe('05 REQ-002 结构与认证', () => {
  let svc;
  before(async () => (svc = await startService()));
  after(() => svc.close());

  it('GET /health 无需认证，只返回状态与协议版本', async () => {
    const r = await get(`${svc.url}/health`, { token: null });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { status: 'ok', protocolVersion: 'marketplace-http-v1' });
  });

  for (const [name, token] of [
    ['缺少 Token', null],
    ['错误 Token', 'wrong-token-0123456789abcdef'],
    ['正确 Token 的前缀', TOKEN.slice(0, -1)],
  ]) {
    it(`${name}：任务接口、状态查询与 legacy 接口均返回 401 与错误结构`, async () => {
      for (const r of [
        await post(`${svc.url}/agents/copywriter/tasks`, invocation({ prompt: 'x' }), { token }),
        await get(`${svc.url}/agents/image/tasks/task_x`, { token }),
        await post(
          `${svc.url}/api/copywriter`,
          { messages: [{ role: 'user', content: 'x' }] },
          { token },
        ),
      ]) {
        assert.equal(r.status, 401);
        assert.equal(r.headers.get('www-authenticate'), 'Bearer');
        assert.equal(r.body.status, 'FAILED');
        assert.deepEqual(r.body.error, {
          code: 'UNAUTHORIZED',
          message: '缺少或无效的访问凭据',
          retryable: false,
        });
      }
    });
  }

  it('正确 Token 进入业务；Token 只认 Authorization 头，不认 query', async () => {
    const ok = await post(`${svc.url}/agents/copywriter/tasks`, invocation({ prompt: 'x' }));
    assert.equal(ok.status, 200);
    const viaQuery = await post(
      `${svc.url}/agents/copywriter/tasks?token=${TOKEN}`,
      invocation({ prompt: 'x' }),
      { token: null },
    );
    assert.equal(viaQuery.status, 401);
  });

  it('日志中没有 Token 明文、请求头或 query', async () => {
    await post(
      `${svc.url}/agents/copywriter/tasks?token=${TOKEN}`,
      invocation({ prompt: 'secret-prompt' }),
    );
    await post(`${svc.url}/agents/copywriter/tasks`, invocation({ prompt: 'x' }), {
      token: 'leaky-wrong-token-xyz-123',
    });
    const all = svc.logs.join('\n');
    assert.ok(svc.logs.length > 0);
    assert.ok(!all.includes(TOKEN));
    assert.ok(!all.includes('leaky-wrong-token'));
    assert.ok(!all.includes('secret-prompt'));
    assert.ok(!/authorization/i.test(all));
  });

  it('checkBearer：格式严格，大小写敏感', () => {
    assert.equal(checkBearer(`Bearer ${TOKEN}`, TOKEN), true);
    assert.equal(checkBearer(`bearer ${TOKEN}`, TOKEN), false);
    assert.equal(checkBearer(`Bearer  ${TOKEN}`, TOKEN), false);
    assert.equal(checkBearer(`Basic ${TOKEN}`, TOKEN), false);
    assert.equal(checkBearer(undefined, TOKEN), false);
    assert.equal(checkBearer(`Bearer ${TOKEN.toUpperCase()}`, TOKEN), false);
  });

  it('配置：Token 过短、live 缺少模型配置时拒绝启动，错误信息不含密钥值', () => {
    assert.throws(() => loadConfig({ AGENT_SERVICE_TOKEN: 'short' }), ConfigError);
    assert.throws(
      () =>
        loadConfig({
          AGENT_SERVICE_TOKEN: TOKEN,
          MODEL_MODE: 'live',
          MODEL_API_KEY: 'sk-secret-value',
        }),
      (e) => e instanceof ConfigError && !e.message.includes('sk-secret-value'),
    );
    assert.throws(
      () => loadConfig({ AGENT_SERVICE_TOKEN: TOKEN, MODEL_MODE: 'prod' }),
      ConfigError,
    );
    const c = loadConfig({ AGENT_SERVICE_TOKEN: TOKEN });
    assert.equal(c.port, 3005);
    assert.equal(c.host, '0.0.0.0');
    assert.equal(c.mode, 'mock');
    assert.notEqual(c.artifactSecret, TOKEN);
  });

  it('请求体格式错误：非 JSON 类型 415、非法 JSON 400、超过 1 MiB 413', async () => {
    const u = `${svc.url}/agents/copywriter/tasks`;
    assert.equal((await post(u, 'x', { headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await post(u, '{bad')).status, 400);
    const big = await post(u, invocation({ prompt: 'x'.repeat(1_100_000) }));
    assert.equal(big.status, 413);
    assert.equal(big.body.error.code, 'PAYLOAD_TOO_LARGE');
  });
});
