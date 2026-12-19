import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/session.service.js';
import {
  createTestApp,
  forgot,
  DEFAULT_PASSWORD,
  loginUser,
  mailOf,
  prismaOf,
  registerUser,
  resetState,
} from './helpers.js';

let app: INestApplication;
const http = () => request(app.getHttpServer());
beforeAll(async () => ({ app } = await createTestApp({ WEB_BASE_URL: 'http://web.test' })));
afterAll(() => app.close());
beforeEach(() => resetState(app));

function tokenFromMail(): string {
  const text = mailOf(app).messages.at(-1)!.text;
  const match = /http:\/\/web\.test\/reset-password\?token=([A-Za-z0-9_-]+)/.exec(text);
  if (!match) throw new Error(`no reset link in mail: ${text}`);
  return decodeURIComponent(match[1]!);
}

describe('REQ-003.01 申请重置', () => {
  it('sends a mail with a one-time link and stores only the token hash', async () => {
    await registerUser(app, 'a@example.com');
    const res = await forgot(app, 'A@example.com');
    expect(res.status).toBe(202);
    expect(mailOf(app).messages).toHaveLength(1);
    expect(mailOf(app).messages[0]!.to).toBe('a@example.com');
    const token = tokenFromMail();
    const stored = await prismaOf(app).passwordResetToken.findMany();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.tokenHash).toBe(hashToken(token));
    expect(stored[0]!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(30 * 60 * 1000);
  });

  it('responds identically for an unknown email and sends nothing', async () => {
    const res = await forgot(app, 'nobody@example.com');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: true });
    expect(mailOf(app).messages).toHaveLength(0);
  });

  it('sends at most 3 mails per email per hour', async () => {
    await registerUser(app, 'b@example.com');
    for (let i = 0; i < 4; i++) {
      expect((await forgot(app, 'b@example.com')).status).toBe(202);
    }
    expect(mailOf(app).messages).toHaveLength(3);
  });
});

describe('REQ-003.02 执行重置', () => {
  it('updates the password, revokes all sessions, and the token works only once', async () => {
    const before = await registerUser(app, 'c@example.com');
    await forgot(app, 'c@example.com');
    const token = tokenFromMail();

    const reset = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token, newPassword: 'NewPassw0rd' });
    expect(reset.status).toBe(204);
    expect((await before.agent.get('/api/v1/users/me')).status).toBe(401);
    await loginUser(app, 'c@example.com', 'NewPassw0rd');
    expect(
      (
        await http()
          .post('/api/v1/auth/login')
          .send({ email: 'c@example.com', password: DEFAULT_PASSWORD })
      ).status,
    ).toBe(401);

    const again = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token, newPassword: 'Another0ne' });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('RESET_TOKEN_INVALID');

    const audit = await prismaOf(app).auditLog.findFirstOrThrow({
      where: { action: 'user.password_reset' },
    });
    expect(audit.resourceId).toBe(before.userId);
    expect(JSON.stringify(audit.metadata)).not.toContain(token);
  });

  it('rejects an expired or unknown token', async () => {
    await registerUser(app, 'd@example.com');
    await forgot(app, 'd@example.com');
    const token = tokenFromMail();
    await prismaOf(app).passwordResetToken.updateMany({
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token, newPassword: 'NewPassw0rd' });
    expect(expired.status).toBe(400);
    expect(expired.body.code).toBe('RESET_TOKEN_INVALID');
    const unknown = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token: 'nope', newPassword: 'NewPassw0rd' });
    expect(unknown.body.code).toBe('RESET_TOKEN_INVALID');
  });

  it('validates the new password strength', async () => {
    const res = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token: 'x', newPassword: 'weak' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });
});

describe('REQ-003.03 修改密码', () => {
  it('rejects a wrong current password with 400 INVALID_CURRENT_PASSWORD', async () => {
    const client = await registerUser(app, 'e@example.com');
    const res = await client
      .put('/api/v1/users/me/password')
      .send({ currentPassword: 'Wrong12345', newPassword: 'NewPassw0rd' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CURRENT_PASSWORD');
  });

  it('keeps the current session and revokes the others', async () => {
    const current = await registerUser(app, 'f@example.com');
    const other = await loginUser(app, 'f@example.com');
    const res = await current
      .put('/api/v1/users/me/password')
      .set('X-Request-Id', 'chpw-1')
      .send({ currentPassword: DEFAULT_PASSWORD, newPassword: 'NewPassw0rd' });
    expect(res.status).toBe(204);
    expect((await current.agent.get('/api/v1/users/me')).status).toBe(200);
    expect((await other.agent.get('/api/v1/users/me')).status).toBe(401);

    const audit = await prismaOf(app).auditLog.findFirstOrThrow({
      where: { action: 'user.password_change' },
    });
    expect(audit.requestId).toBe('chpw-1');
    expect(audit.metadata).toEqual({ revokedSessions: 1 });
  });
});
