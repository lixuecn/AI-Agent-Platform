import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { assertTestDatabaseUrl, createPrismaClient, credits } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { publishCopywriter } from './provider-agents';

const api = 'http://127.0.0.1:3100/api/v1';
const p95 = (samples: number[]) =>
  samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!;
test('19 容量基线：50 个独立在线会话，10 个并发 Run', async () => {
  test.setTimeout(120000);
  const env = rootEnv();
  const db = createPrismaClient(assertTestDatabaseUrl(env.DATABASE_URL_TEST, env.DATABASE_URL));
  const latencies: number[] = [],
    admissions: number[] = [],
    delivery: number[] = [];
  try {
    const id = await publishCopywriter(randomUUID().slice(0, 8), 10);
    const clients = await Promise.all(
      Array.from({ length: 50 }, async () => {
        const sid = randomBytes(32).toString('base64url'),
          csrf = randomUUID();
        const user = await db.user.create({
          data: {
            email: randomUUID() + '@example.com',
            passwordHash: 'disabled',
            nickname: '压测',
            sessions: {
              create: {
                tokenHash: createHash('sha256').update(sid).digest('hex'),
                expiresAt: new Date(Date.now() + 300000),
              },
            },
          },
        });
        await credits.openAccount(db, user.id, 1000);
        const headers = {
          Cookie: 'sid=' + sid + '; csrf_token=' + csrf,
          'X-CSRF-Token': csrf,
          'Content-Type': 'application/json',
        };
        async function request(path: string, data?: unknown, group?: number[]) {
          const start = performance.now();
          const res = await fetch(api + path, {
            headers: { ...headers, 'Idempotency-Key': randomUUID() },
            method: data ? 'POST' : 'GET',
            body: JSON.stringify(data),
            signal: AbortSignal.timeout(20000),
          });
          const value = await res.json();
          if (!res.ok) throw Error(path + ' ' + res.status + ' ' + value.code);
          group?.push(Math.ceil(performance.now() - start));
          return value;
        }
        return { headers, request };
      }),
    );
    await Promise.all(clients.map((c) => c.request('/users/me')));
    const buyers = clients.slice(0, 10);
    const quotes = await Promise.all(
      buyers.map((c) =>
        c.request('/jobs/quote', {
          title: '容量测试',
          description: '新品上市',
          mode: 'agent',
          agentId: id,
          input: { prompt: '新品咖啡' },
          budgetCredits: 100,
        }),
      ),
    );
    const runs = buyers.map(async (c, i) => {
      const { runId } = await c.request(
        '/jobs',
        { quoteId: quotes[i].quoteId, budgetCredits: 100, confirmedDataRecipients: [id] },
        admissions,
      );
      const events = await fetch(api + '/runs/' + runId + '/events', {
        headers: c.headers,
        signal: AbortSignal.timeout(60000),
      });
      expect(events.status).toBe(200);
      let buffer = '',
        last = 0;
      for await (const chunk of events.body!.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const e = JSON.parse(line.slice(6));
          expect(e.sequence).toBe(++last);
          delivery.push(Date.now() - Date.parse(e.timestamp));
        }
      }
      const run = await c.request('/runs/' + runId);
      expect(run.status).toBe('SUCCEEDED');
      expect(last).toBe(run.lastSeq);
    });
    const reads = clients.map(async (c) => {
      for (const path of [
        '/users/me',
        '/credits/account',
        '/jobs',
        '/users/me',
        '/credits/account',
      ])
        await c.request(path, undefined, latencies);
    });
    await Promise.all([...runs, ...reads]);
    const report = {
      users: clients.length,
      runs: runs.length,
      reads: latencies.length,
      events: delivery.length,
      readP95Ms: p95(latencies),
      admissionP95Ms: p95(admissions),
      deliveryP95Ms: p95(delivery),
    };
    console.log(JSON.stringify(report));
    await test.info().attach('capacity.json', {
      body: JSON.stringify(report),
      contentType: 'application/json',
    });
    expect.soft(report.readP95Ms).toBeLessThanOrEqual(500);
    expect.soft(report.admissionP95Ms).toBeLessThanOrEqual(1000);
    expect.soft(report.deliveryP95Ms).toBeLessThanOrEqual(2000);
  } finally {
    await db.$disconnect();
  }
});
