import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { createTestApp, prismaOf, resetState } from './helpers.js';

let app: INestApplication;
let audit: AuditService;
beforeAll(async () => {
  ({ app } = await createTestApp());
  audit = app.get(AuditService);
});
afterAll(() => app.close());
beforeEach(() => resetState(app));

describe('REQ-007 审计日志', () => {
  it('redacts sensitive metadata before writing', async () => {
    await audit.record({
      actorId: null,
      action: 'test.redact',
      resourceType: 'test',
      metadata: {
        reason: 'ok',
        password: 'p',
        nested: { resetToken: 't', apiKey: 'k', keep: 1 },
        list: [{ secret: 's' }],
      },
    });
    const row = await prismaOf(app).auditLog.findFirstOrThrow({ where: { action: 'test.redact' } });
    expect(row.metadata).toEqual({
      reason: 'ok',
      password: '[REDACTED]',
      nested: { resetToken: '[REDACTED]', apiKey: '[REDACTED]', keep: 1 },
      list: [{ secret: '[REDACTED]' }],
    });
  });

  it('rolls back together with the business transaction', async () => {
    await expect(
      prismaOf(app).$transaction(async (tx) => {
        await audit.record({ actorId: null, action: 'test.rollback', resourceType: 'test' }, tx);
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');
    expect(await prismaOf(app).auditLog.count({ where: { action: 'test.rollback' } })).toBe(0);
  });
});
