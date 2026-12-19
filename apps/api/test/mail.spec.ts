import { describe, expect, it } from 'vitest';
import { createMailTransport, LogMailTransport, MailService } from '../src/mail/mail.service.js';
import type { Env } from '../src/config/env.js';

const env = { MAIL_TRANSPORT: 'log', MAIL_FROM: 'Test <t@example.com>' } as Env;

describe('MailService', () => {
  it('uses the log transport by default and keeps recent messages', async () => {
    const transport = createMailTransport(env);
    expect(transport).toBeInstanceOf(LogMailTransport);
    const svc = new MailService(transport, env);
    expect(await svc.send({ to: 'a@example.com', subject: 's', text: 'hello' })).toBe(true);
    expect((transport as LogMailTransport).messages[0]).toMatchObject({
      to: 'a@example.com',
      from: 'Test <t@example.com>',
    });
  });

  it('requires SMTP_URL for the smtp transport', () => {
    expect(() => createMailTransport({ ...env, MAIL_TRANSPORT: 'smtp' } as Env)).toThrow(
      /SMTP_URL/,
    );
  });

  it('reports send failures without throwing', async () => {
    const svc = new MailService({ send: () => Promise.reject(new Error('smtp down')) }, env);
    expect(await svc.send({ to: 'a@example.com', subject: 's', text: 't' })).toBe(false);
  });
});
