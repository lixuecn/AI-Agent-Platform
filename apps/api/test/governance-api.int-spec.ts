import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MONITOR_MAX_CHECKS } from '@agent-studio/contracts';
import { acquireLease } from '@agent-studio/service-governance';
import { createTestApp, prismaOf, resetState } from './helpers.js';
import { createDraft, developer, seedCapabilities, withRoles } from './registry-helpers.js';

let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp());
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
});

/** 开发者通过 API 创建草稿，再直接写库发布版本 1（maxConcurrency=3）。 */
async function published(email: string) {
  const dev = await developer(app, email);
  const { body } = await createDraft(dev);
  const id = body.id as string;
  const db = prismaOf(app);
  const version = await db.agentVersion.create({
    data: {
      agentId: id,
      version: 1,
      snapshot: {},
      protocolVersion: 'marketplace-http-v1',
      executionMode: 'sync',
      visibility: 'PUBLIC',
      priceMode: 'free',
      priceCredits: 0,
      limits: { maxConcurrency: 3, timeoutSeconds: 60 },
      dataPolicy: 'task-input-only',
      endpoint: {
        create: {
          agentId: id,
          executeUrl: 'https://agent.example.com/run',
          healthUrl: 'https://agent.example.com/health',
          host: 'agent.example.com',
        },
      },
    },
  });
  await db.agent.update({
    where: { id },
    data: {
      status: 'PUBLISHED',
      draftStatus: 'CLEAN',
      currentVersionId: version.id,
      visibility: 'PUBLIC',
    },
  });
  return { dev, id, versionId: version.id, url: `/api/v1/developer/agents/${id}` };
}

describe('10 REQ-004 开发者服务监控（健康、并发与调用指标）', () => {
  it('返回健康状态、时间范围内的探测历史（含版本号）与当前并发；列表与详情显示真实健康状态', async () => {
    const { dev, id, versionId, url } = await published('mon@example.com');
    const db = prismaOf(app);
    const now = Date.now();
    await db.agentHealthCheck.createMany({
      data: [
        {
          agentId: id,
          agentVersionId: versionId,
          ok: true,
          status: 'UNKNOWN',
          latencyMs: 12,
          observedAt: new Date(now - 120_000),
        },
        {
          agentId: id,
          agentVersionId: versionId,
          ok: false,
          status: 'HEALTHY',
          latencyMs: 5000,
          reason: '请求超时（5000 ms）',
          observedAt: new Date(now - 60_000),
        },
        {
          agentId: id,
          agentVersionId: versionId,
          ok: true,
          status: 'HEALTHY',
          latencyMs: 9,
          observedAt: new Date(now - 3 * 86_400_000),
        },
      ],
    });
    await db.agentHealthState.create({
      data: {
        agentId: id,
        agentVersionId: versionId,
        status: 'HEALTHY',
        nextProbeAt: new Date(now + 30_000),
      },
    });
    await acquireLease(db, { agentId: id, invocationId: 'inv-1', ttlMs: 60_000 });
    await acquireLease(db, { agentId: id, invocationId: 'inv-2', ttlMs: 60_000 });
    await db.serviceLease.update({
      where: { invocationId: 'inv-2' },
      data: { status: 'EXPIRED_PENDING_RECONCILE' },
    });

    const res = await dev.agent.get(`${url}/metrics`);
    expect(res.status).toBe(200);
    expect(res.body.health).toMatchObject({ status: 'HEALTHY', reason: null });
    expect(res.body.concurrency).toEqual({ current: 2, pendingReconcile: 1, limit: 3 });
    // 默认最近 24 小时：3 天前的记录不在范围内；最新在前
    expect(res.body.checks).toHaveLength(2);
    expect(res.body.checks[0]).toMatchObject({
      ok: false,
      latencyMs: 5000,
      version: 1,
      reason: '请求超时（5000 ms）',
    });

    const wide = await dev.agent.get(`${url}/metrics`).query({
      from: new Date(now - 4 * 86_400_000).toISOString(),
      to: new Date(now).toISOString(),
    });
    expect(wide.body.checks).toHaveLength(3);

    const list = (await dev.agent.get('/api/v1/developer/agents')).body as {
      id: string;
      health: string;
    }[];
    expect(list.find((a) => a.id === id)?.health).toBe('HEALTHY');
    expect((await dev.agent.get(url)).body.health).toBe('HEALTHY');
  });

  it('CR2：默认 24 小时内每分钟一次的探测全部返回（早期故障不被截断）；超过上限才截断并标记', async () => {
    const { dev, id, versionId, url } = await published('mon-many@example.com');
    const db = prismaOf(app);
    const now = Date.now();
    const rows = (n: number, stepMs: number) =>
      Array.from({ length: n }, (_, i) => ({
        agentId: id,
        agentVersionId: versionId,
        ok: i !== n - 1, // 最早的一条是失败
        status: 'HEALTHY' as const,
        latencyMs: 10,
        observedAt: new Date(now - 1000 - i * stepMs),
      }));
    await db.agentHealthCheck.createMany({ data: rows(1430, 60_000) }); // 约 23.8 小时
    const day = (await dev.agent.get(`${url}/metrics`)).body as {
      checks: { ok: boolean }[];
      checksTruncated: boolean;
    };
    expect(day.checks).toHaveLength(1430);
    expect(day.checksTruncated).toBe(false);
    expect(day.checks.at(-1)!.ok).toBe(false);

    await db.agentHealthCheck.deleteMany({ where: { agentId: id } });
    await db.agentHealthCheck.createMany({ data: rows(MONITOR_MAX_CHECKS + 1, 50_000) });
    const capped = (await dev.agent.get(`${url}/metrics`)).body as {
      checks: unknown[];
      checksTruncated: boolean;
    };
    expect(capped.checks).toHaveLength(MONITOR_MAX_CHECKS);
    expect(capped.checksTruncated).toBe(true);
  });

  it('未发布的服务：UNKNOWN、无历史、并发上限为空', async () => {
    const dev = await developer(app, 'draft@example.com');
    const { body } = await createDraft(dev);
    const res = await dev.agent.get(`/api/v1/developer/agents/${body.id as string}/metrics`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      health: { status: 'UNKNOWN', reason: null, changedAt: null, nextProbeAt: null },
      checks: [],
      breaker: { state: 'CLOSED', reason: null, openUntil: null, cooldownMs: 120_000, events: [] },
      checksTruncated: false,
      concurrency: { current: 0, pendingReconcile: 0, limit: null },
      metrics: {
        total: 0,
        succeeded: 0,
        failed: 0,
        timedOut: 0,
        unknown: 0,
        cancelled: 0,
        inFlight: 0,
        successRate: { value: null, sampleCount: 0, trusted: false },
        p50Ms: null,
        p95Ms: null,
        queueWaitP95Ms: null,
      },
      hourly: [],
    });
  });

  it('权限与参数：他人的服务 404（审核员也看不到）；普通用户 403；时间参数不合法 400', async () => {
    const { url } = await published('owner@example.com');
    const other = await developer(app, 'other@example.com');
    expect((await other.agent.get(`${url}/metrics`)).status).toBe(404);
    const reviewer = await withRoles(app, 'rv@example.com', ['USER', 'DEVELOPER', 'REVIEWER']);
    expect((await reviewer.agent.get(`${url}/metrics`)).status).toBe(404);
    const plain = await withRoles(app, 'plain@example.com', ['USER']);
    expect((await plain.agent.get(`${url}/metrics`)).status).toBe(403);
    const owner = await developer(app, 'owner2@example.com');
    const mine = (await createDraft(owner)).body.id as string;
    const bad = await owner.agent
      .get(`/api/v1/developer/agents/${mine}/metrics`)
      .query({ from: 'yesterday' });
    expect(bad.status).toBe(400);
    const reversed = await owner.agent
      .get(`/api/v1/developer/agents/${mine}/metrics`)
      .query({ from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' });
    expect(reversed.status).toBe(400);
  });
});
