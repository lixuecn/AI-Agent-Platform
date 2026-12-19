import { describe, expect, it } from 'vitest';
import { CreditsError } from '@agent-studio/database';
import { AllExceptionsFilter } from '../src/common/errors/all-exceptions.filter.js';

function run(err: unknown) {
  const out: { status?: number; body?: Record<string, unknown> } = {};
  const res = {
    getHeader: () => 'rid',
    setHeader: () => undefined,
    headersSent: false,
    status(s: number) {
      out.status = s;
      return this;
    },
    json(b: Record<string, unknown>) {
      out.body = b;
    },
  };
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ id: 'rid', headers: {} }),
      getResponse: () => res,
    }),
  };
  new AllExceptionsFilter().catch(err, host as never);
  return out;
}

describe('03 积分错误映射', () => {
  it.each([
    ['INSUFFICIENT_CREDITS', 402, 'INSUFFICIENT_CREDITS'],
    ['HOLD_NOT_FOUND', 404, 'NOT_FOUND'],
    ['INVALID_AMOUNT', 400, 'VALIDATION_FAILED'],
    ['IDEMPOTENCY_CONFLICT', 409, 'CONFLICT'],
    ['PRICE_NOT_CONFIGURED', 422, 'PRICE_NOT_CONFIGURED'],
  ] as const)('%s → %i %s', (code, status, mapped) => {
    const out = run(new CreditsError(code, '中文信息'));
    expect(out.status).toBe(status);
    expect(out.body).toMatchObject({ code: mapped, message: '中文信息', requestId: 'rid' });
  });
});
