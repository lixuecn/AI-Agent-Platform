import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

let app: INestApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /api/v1/health', () => {
  it('returns 200 when database and redis are up', async () => {
    ({ app } = await createTestApp());
    const res = await request(app!.getHttpServer()).get('/api/v1/health');
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'up', redis: 'up' } });
    expect(res.status).toBe(200);
  });

  it('returns 503 within 3s when redis is unreachable', async () => {
    ({ app } = await createTestApp({ REDIS_URL: 'redis://127.0.0.1:59998' }));
    const started = Date.now();
    const res = await request(app!.getHttpServer()).get('/api/v1/health');
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ database: 'up', redis: 'down' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('is only served under the /api/v1 prefix', async () => {
    ({ app } = await createTestApp());
    const res = await request(app!.getHttpServer()).get('/health');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });
});
