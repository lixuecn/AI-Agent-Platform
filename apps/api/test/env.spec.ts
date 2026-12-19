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
      }),
    ).not.toThrow();
  });

  it('requires SMTP_URL when MAIL_TRANSPORT=smtp', () => {
    expect(() => loadEnv({ ...valid, MAIL_TRANSPORT: 'smtp' })).toThrow(/SMTP_URL/);
  });

  it('does not trust proxy headers by default', () => {
    expect(loadEnv(valid).TRUST_PROXY).toBe(0);
    expect(loadEnv({ ...valid, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
  });
});
