import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS } from '../src/common/logger.js';

describe('log redaction', () => {
  it('redacts sensitive fields at top level and nested levels', () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const logger = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, stream);
    logger.info({
      password: 'p1',
      user: { apiKey: 'k1', name: 'alice' },
      deep: { config: { secret: 's1', token: 't1' } },
      req: { headers: { authorization: 'Bearer x', cookie: 'sid=1', host: 'h' } },
    });
    const out = lines.join('');
    for (const leaked of ['p1', 'k1', 's1', 't1', 'Bearer x', 'sid=1'])
      expect(out).not.toContain(leaked);
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('alice');
    expect(out).toContain('"host":"h"');
  });

  it('redacts the referer header (reset-password links carry tokens)', () => {
    expect(REDACT_PATHS).toContain('req.headers.referer');
  });
});
