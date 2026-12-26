import { randomBytes } from 'node:crypto';
import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, testRedisUrl } from './helpers.js';

const workerEntry = path.resolve(import.meta.dirname, '../../worker/dist/main.js');
let app: INestApplication;
let worker: ChildProcess;

beforeAll(async () => {
  ({ app } = await createTestApp());
  worker = spawn(process.execPath, [workerEntry], {
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL_TEST,
      REDIS_URL: testRedisUrl(),
      LOG_LEVEL: 'info',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  worker.stdout!.on('data', (d) => (output += d));
  const started = Date.now();
  while (!output.includes('worker started')) {
    if (worker.exitCode !== null) throw new Error(`worker exited early: ${output}`);
    if (Date.now() - started > 15_000) throw new Error('worker did not start in 15s');
    await new Promise((r) => setTimeout(r, 100));
  }
});

afterAll(async () => {
  worker?.kill('SIGTERM');
  await app?.close();
});

async function poll(server: unknown, id: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(server as never).get(`/api/v1/dev/smoke/${id}`);
    if (res.status === 200) return res.body;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('smoke result not ready in time');
}

describe('smoke queue (API → Redis → Worker)', () => {
  it('processes an enqueued job within 5s', async () => {
    const enq = await request(app.getHttpServer()).post('/api/v1/dev/smoke').send({ echo: 'ping' });
    expect(enq.status).toBe(202);
    const result = await poll(app.getHttpServer(), enq.body.id, 5000);
    expect(result).toMatchObject({ id: enq.body.id, echo: 'ping' });
  });

  it('returns 503 quickly when the queue is unavailable', async () => {
    const { app: downApp } = await createTestApp({ REDIS_URL: 'redis://127.0.0.1:59998' });
    try {
      const started = Date.now();
      const res = await request(downApp.getHttpServer())
        .post('/api/v1/dev/smoke')
        .send({ echo: 'x' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await downApp.close();
    }
  });

  it('does not register dev endpoints in production', async () => {
    const { app: prodApp } = await createTestApp({
      NODE_ENV: 'production',
      MAIL_TRANSPORT: 'smtp',
      SMTP_URL: 'smtp://user:pass@mail.invalid:587',
      // 08：生产必须配置凭据主密钥
      CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
      // 20：生产回调地址必须 https
      PUBLIC_API_BASE_URL: 'https://platform.example.com/api/v1',
    });
    try {
      const res = await request(prodApp.getHttpServer())
        .post('/api/v1/dev/smoke')
        .send({ echo: 'x' });
      expect(res.status).toBe(404);
    } finally {
      await prodApp.close();
    }
  });
});
