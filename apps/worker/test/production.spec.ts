import { randomBytes } from 'node:crypto';
import { it, expect } from 'vitest';
import { loadWorkerConfig } from '../src/config.js';
it('19 生产 Worker 禁止开发放行与验证桩，要求 https 和有效主密钥', () => {
  const env = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://localhost/db',
    REDIS_URL: 'redis://localhost',
    PUBLIC_API_BASE_URL: 'https://studio.example.com/api/v1',
    CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
  };
  expect(() => loadWorkerConfig(env)).not.toThrow();
  for (const bad of [
    { AGENT_ALLOW_INSECURE_ENDPOINTS: 'true' },
    { VERIFICATION_STUB_FILE: 'stub' },
    { PUBLIC_API_BASE_URL: 'http://localhost' },
    { CREDENTIALS_MASTER_KEY: 'bad' },
  ])
    expect(() => loadWorkerConfig({ ...env, ...bad })).toThrow();
});
