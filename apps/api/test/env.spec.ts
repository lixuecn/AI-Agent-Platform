import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadEnv } from '../src/config/env.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

describe('loadEnv', () => {
  it('applies defaults for a valid config', () => {
    const env = loadEnv(valid);
    expect(env.PORT).toBe(3000);
    expect(env.STORAGE_DRIVER).toBe('local');
  });

  it('07 长任务支持：异步超时上限默认 3600，取值 120–86400', () => {
    expect(loadEnv(valid).AGENT_ASYNC_TIMEOUT_MAX_SECONDS).toBe(3600);
    expect(
      loadEnv({ ...valid, AGENT_ASYNC_TIMEOUT_MAX_SECONDS: '86400' })
        .AGENT_ASYNC_TIMEOUT_MAX_SECONDS,
    ).toBe(86400);
    for (const bad of ['119', '86401', 'abc'])
      expect(() => loadEnv({ ...valid, AGENT_ASYNC_TIMEOUT_MAX_SECONDS: bad })).toThrow(
        ConfigError,
      );
  });

  it('throws ConfigError naming missing variables without leaking values', () => {
    const secret = 'redis://:super-secret@localhost:6379';
    try {
      loadEnv({ REDIS_URL: secret, PORT: 'abc' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const e = err as ConfigError;
      expect(e.variables).toEqual(expect.arrayContaining(['DATABASE_URL', 'PORT']));
      expect(e.message).toContain('DATABASE_URL');
      expect(e.message).not.toContain('super-secret');
    }
  });

  it('rejects the log mail transport in production', () => {
    expect(() => loadEnv({ ...valid, NODE_ENV: 'production' })).toThrow(/MAIL_TRANSPORT/);
    expect(() =>
      loadEnv({
        ...valid,
        NODE_ENV: 'production',
        MAIL_TRANSPORT: 'smtp',
        SMTP_URL: 'smtp://u:p@mail.example.com:587',
        CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
        PUBLIC_API_BASE_URL: 'https://platform.example.com/api/v1',
      }),
    ).not.toThrow();
  });

  it('20: production requires an https PUBLIC_API_BASE_URL (webhook address shown to providers)', () => {
    const prod = {
      ...valid,
      NODE_ENV: 'production',
      MAIL_TRANSPORT: 'smtp',
      SMTP_URL: 'smtp://u:p@mail.example.com:587',
      CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
    };
    expect(() => loadEnv(prod)).toThrow(/PUBLIC_API_BASE_URL/);
    expect(() => loadEnv({ ...prod, PUBLIC_API_BASE_URL: 'http://p.example.com/api/v1' })).toThrow(
      /PUBLIC_API_BASE_URL/,
    );
    expect(loadEnv(valid).PUBLIC_API_BASE_URL).toBe('http://localhost:3000/api/v1');
  });

  it('08: production requires a valid CREDENTIALS_MASTER_KEY and forbids the verification stub', () => {
    const prod = {
      ...valid,
      NODE_ENV: 'production',
      MAIL_TRANSPORT: 'smtp',
      SMTP_URL: 'smtp://u:p@mail.example.com:587',
      PUBLIC_API_BASE_URL: 'https://platform.example.com/api/v1',
    };
    expect(() => loadEnv(prod)).toThrow(/CREDENTIALS_MASTER_KEY/);
    const key = randomBytes(32).toString('base64');
    expect(() => loadEnv({ ...prod, CREDENTIALS_MASTER_KEY: key })).not.toThrow();
    expect(() =>
      loadEnv({ ...prod, CREDENTIALS_MASTER_KEY: key, VERIFICATION_STUB_FILE: '/tmp/stub.json' }),
    ).toThrow(/VERIFICATION_STUB_FILE/);
    // 开发环境可以不配置主密钥；配置了就必须是 32 字节 base64，错误信息不回显密钥
    expect(loadEnv(valid).CREDENTIALS_MASTER_KEY).toBeUndefined();
    const bad = randomBytes(16).toString('base64');
    try {
      loadEnv({ ...valid, CREDENTIALS_MASTER_KEY: bad });
      expect.unreachable();
    } catch (err) {
      expect((err as ConfigError).variables).toEqual(['CREDENTIALS_MASTER_KEY']);
      expect((err as Error).message).not.toContain(bad);
    }
  });

  it('requires SMTP_URL when MAIL_TRANSPORT=smtp', () => {
    expect(() => loadEnv({ ...valid, MAIL_TRANSPORT: 'smtp' })).toThrow(/SMTP_URL/);
  });

  it('does not trust proxy headers by default', () => {
    expect(loadEnv(valid).TRUST_PROXY).toBe(0);
    expect(loadEnv({ ...valid, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
  });
});

it('19 生产 API 必须拒绝开发出站开关', () => {
  expect(() =>
    loadEnv({
      ...valid,
      NODE_ENV: 'production',
      AGENT_ALLOW_INSECURE_ENDPOINTS: 'true',
      MAIL_TRANSPORT: 'smtp',
      SMTP_URL: 'smtps://example.com',
      CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
    }),
  ).toThrow(/AGENT_ALLOW_INSECURE_ENDPOINTS/);
});
