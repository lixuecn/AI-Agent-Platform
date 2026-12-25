// 19 CR B-S02：原始模板不能直接通过生产启动配置校验
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.mjs';

/** 按 .env 语法读取模板（忽略注释与空行） */
function template() {
  const env = {};
  for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(
    '\n',
  )) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }
  return env;
}
const TOKEN = 'a'.repeat(64);
const prod = { NODE_ENV: 'production', PUBLIC_BASE_URL: 'https://agent.example.com' };

test('原始模板在生产环境拒绝启动（令牌为空）', () => {
  assert.throws(() => loadConfig({ ...template(), NODE_ENV: 'production' }), ConfigError);
});

test('历史模板占位令牌在任何环境都拒绝', () => {
  assert.throws(
    () => loadConfig({ ...template(), AGENT_SERVICE_TOKEN: 'replace_with_random_token' }),
    /占位值/,
  );
});

test('生产环境要求 https 的 PUBLIC_BASE_URL', () => {
  const base = { ...template(), AGENT_SERVICE_TOKEN: TOKEN, NODE_ENV: 'production' };
  assert.throws(() => loadConfig({ ...base, PUBLIC_BASE_URL: '' }), /PUBLIC_BASE_URL/);
  assert.throws(
    () => loadConfig({ ...base, PUBLIC_BASE_URL: 'http://agent.example.com' }),
    /PUBLIC_BASE_URL/,
  );
  assert.equal(loadConfig({ ...base, ...prod }).publicBaseUrl, 'https://agent.example.com');
});

test('生产环境禁止 ALLOW_INSECURE_ATTACHMENT_URLS', () => {
  assert.throws(
    () =>
      loadConfig({
        ...template(),
        AGENT_SERVICE_TOKEN: TOKEN,
        ...prod,
        ALLOW_INSECURE_ATTACHMENT_URLS: 'true',
      }),
    /ALLOW_INSECURE_ATTACHMENT_URLS/,
  );
});

test('live 模式拒绝模板里的模型占位值', () => {
  assert.throws(
    () =>
      loadConfig({
        ...template(),
        AGENT_SERVICE_TOKEN: TOKEN,
        ...prod,
        MODEL_MODE: 'live',
      }),
    /占位值/,
  );
});

test('非生产环境（本地联调）仍可用 http 地址', () => {
  const c = loadConfig({ AGENT_SERVICE_TOKEN: TOKEN, PUBLIC_BASE_URL: 'http://localhost:3005' });
  assert.equal(c.publicBaseUrl, 'http://localhost:3005');
});
