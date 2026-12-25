import { NotFoundException } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AllExceptionsFilter } from '../src/common/errors/all-exceptions.filter.js';
import { AppException } from '../src/common/errors/app-exception.js';

function run(exception: unknown) {
  const json = vi.fn();
  const setHeader = vi.fn();
  const res = {
    status: vi.fn().mockReturnThis(),
    json,
    setHeader,
    headersSent: false,
    getHeader: () => undefined,
  };
  const host = {
    switchToHttp: () => ({ getRequest: () => ({ id: 'req-1' }), getResponse: () => res }),
  } as unknown as ArgumentsHost;
  new AllExceptionsFilter().catch(exception, host);
  // 错误响应一律不缓存（浏览器会长期缓存无缓存头的 410）
  expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  return {
    status: res.status.mock.calls[0]![0] as number,
    body: json.mock.calls[0]![0] as Record<string, unknown>,
  };
}

describe('AllExceptionsFilter', () => {
  it('maps AppException', () => {
    const { status, body } = run(new AppException('INSUFFICIENT_CREDITS', '积分不足'));
    expect(status).toBe(402);
    expect(body).toEqual({
      code: 'INSUFFICIENT_CREDITS',
      message: '积分不足',
      details: undefined,
      requestId: 'req-1',
    });
  });

  it('maps ZodError with field details', () => {
    const r = z.object({ title: z.string() }).safeParse({});
    const { status, body } = run(r.error);
    expect(status).toBe(400);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.details).toEqual([expect.objectContaining({ path: 'title' })]);
  });

  it('maps Nest HttpException', () => {
    expect(run(new NotFoundException()).body.code).toBe('NOT_FOUND');
  });

  it('maps Prisma unique violation to CONFLICT', () => {
    expect(run(Object.assign(new Error('x'), { code: 'P2002' })).status).toBe(409);
  });

  it('hides internals of unknown errors', () => {
    const { status, body } = run(new Error('SELECT * FROM users; password=hunter2'));
    expect(status).toBe(500);
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(body)).not.toMatch(/SELECT|hunter2|stack/);
  });
});
