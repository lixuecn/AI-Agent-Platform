import { createServer } from 'node:http';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@agent-studio/database';
import { counterLines } from './counters.js';

/**
 * Worker 健康与指标端点。队列积压（studio_queue_*）改由 API 指标端点按 17 工作台口径输出（19 CR B-I03），
 * 这里输出本进程计数器（凭据被拒等，19 CR B-I02）。
 */
export async function workerMetrics(port: number, connection: Redis, db: PrismaClient) {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || !['/health', '/metrics'].includes(req.url ?? ''))
      return res.writeHead(404).end();
    const value =
      req.url === '/health'
        ? Promise.all([connection.ping(), db.$queryRaw`SELECT 1`]).then(() => 'ok')
        : Promise.resolve(counterLines().join('\n') + '\n');
    void value.then(
      (body) => res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' }).end(body),
      () => res.writeHead(503).end(),
    );
  });
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(port, () => resolve()),
  );
  return {
    name: 'metrics',
    close: async () => {
      server.close();
    },
  };
}
