import { Queue } from 'bullmq';
import { it, expect } from 'vitest';
import { QueueName } from '@agent-studio/contracts';
import { RedisService } from '../src/infra/redis.service.js';
import { Metrics } from '../src/infra/metrics.js';
import { createTestApp } from './helpers.js';
import { orderAgent, publish, setup } from './acceptance-fixtures.js';
import { openApi } from '../src/openapi.js';

it('19 受理后 HTTP 和任务指标增长，生产契约排除开发接口，业务端口不暴露指标', async () => {
  const { app, env } = await createTestApp();
  try {
    const c = await setup(app, 'metrics');
    const metrics = app.get(Metrics);
    expect(await metrics.render()).toContain('studio_jobs_5m 0\n');
    const { runId } = await orderAgent(c, await publish(c, 10), 100);
    const text = await metrics.render();
    expect(text).toContain('studio_jobs_5m 1\n');
    expect(text).toMatch(/studio_http_requests_total\{code="202"\} [1-9]/);
    expect(text).toContain('studio_http_duration_seconds_bucket{le="0.5"}');
    expect(text).not.toContain(runId);
    await c.user.agent.get('/metrics').expect(404);
    await c.user.agent.get('/api/v1/docs').expect(404);
    const doc = openApi(env);
    expect(doc.paths['/runs/{id}/events']?.get).toBeDefined();
    expect(doc.paths['/jobs']?.post).toHaveProperty('requestBody');
    expect(Object.keys(doc.paths).some((p) => p.startsWith('/dev/'))).toBe(false);
    // 与运行时一致（19 CR B-I04）：上传缺文件拒绝、签名下载缺 exp/sig 拒绝
    const upload = doc.paths['/attachments']?.post as {
      requestBody: { content: Record<string, { schema: { required?: string[] } }> };
    };
    expect(upload.requestBody.content['multipart/form-data']!.schema.required).toEqual(['file']);
    const signed = Object.entries(doc.paths).flatMap(([p, ops]) =>
      Object.values(ops).flatMap((op) =>
        ((op as { parameters: { in: string; name: string; required: boolean }[] }).parameters ?? [])
          .filter((x) => x.in === 'query' && (x.name === 'exp' || x.name === 'sig'))
          .map((x) => [p, x.name, x.required] as const),
      ),
    );
    expect(signed.length).toBeGreaterThanOrEqual(4);
    expect(signed.every(([, , required]) => required)).toBe(true);
  } finally {
    await app.close();
  }
});

it('19 CR B-I03：队列最老等待按实际进入等待的时刻计算，计划延迟不计入', async () => {
  const { app } = await createTestApp();
  const q = new Queue(QueueName.AGENT_HEALTH, {
    connection: app.get(RedisService).queueConnection,
  });
  try {
    await q.obliterate({ force: true });
    // 十分钟前创建、延迟十分钟的任务刚到期进入等待：按创建时间算会是 600 秒
    const job = await q.add('probe', {}, { delay: 600_000, timestamp: Date.now() - 600_000 });
    await job.promote();
    const text = await app.get(Metrics).render();
    expect(text).toMatch(/studio_queue_depth\{queue="agent-health"\} 1\n/);
    const age = Number(
      /studio_queue_oldest_seconds\{queue="agent-health"\} ([\d.]+)/.exec(text)![1],
    );
    expect(age).toBeLessThan(30);
  } finally {
    await q.obliterate({ force: true });
    await q.close();
    await app.close();
  }
});
