import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());

describe('unified errors and request id', () => {
  it('returns VALIDATION_FAILED with field details', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/dev/smoke').send({ echo: '' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.details[0].path).toBe('echo');
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
    expect(res.body).not.toHaveProperty('stack');
  });

  it('returns a request id for malformed JSON bodies', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/dev/smoke')
      .set('Content-Type', 'application/json')
      .set('X-Request-Id', 'bad-json-1')
      .send('{"echo":');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.headers['x-request-id']).toBe('bad-json-1');
    expect(res.body.requestId).toBe('bad-json-1');
  });

  it('echoes a valid X-Request-Id', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/health')
      .set('X-Request-Id', 'trace-123');
    expect(res.headers['x-request-id']).toBe('trace-123');
  });

  it('replaces an invalid X-Request-Id', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/nope')
      .set('X-Request-Id', 'bad id!');
    expect(res.status).toBe(404);
    expect(res.headers['x-request-id']).not.toBe('bad id!');
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  // 错误响应禁止缓存：Chrome 对不带缓存头的 410/404 等可能长期缓存，问题修复后仍显示失败（2026-12-24）
  it.each([
    [
      '参数校验 400',
      () => request(app.getHttpServer()).post('/api/v1/dev/smoke').send({ echo: '' }),
      400,
    ],
    ['未登录 401', () => request(app.getHttpServer()).get('/api/v1/users/me'), 401],
    ['前缀内未知路径 404', () => request(app.getHttpServer()).get('/api/v1/nope'), 404],
    ['前缀外兜底 404', () => request(app.getHttpServer()).get('/nope'), 404],
  ])('%s 带 Cache-Control: no-store', async (_name, send, status) => {
    const res = await send();
    expect(res.status).toBe(status);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
