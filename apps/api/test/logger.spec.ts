import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { describe, expect, it } from 'vitest';
import { createLoggerParams, REDACT_PATHS } from '../src/common/logger.js';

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

  it('does not log attachment read signatures in access logs (13 CR)', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const opts = createLoggerParams('info', false).pinoHttp as Record<string, unknown>;
    const mw = pinoHttp({ ...opts, transport: undefined }, stream);
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      mw(req, res);
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    await fetch(`http://127.0.0.1:${port}/api/v1/attachments/x/content?exp=123&sig=TOPSECRETSIG`);
    await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => server.close(r));
    const out = lines.join('');
    expect(out).toContain('exp=123');
    expect(out).not.toContain('TOPSECRETSIG');
  });
});
