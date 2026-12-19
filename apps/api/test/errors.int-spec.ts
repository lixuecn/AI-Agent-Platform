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
});
