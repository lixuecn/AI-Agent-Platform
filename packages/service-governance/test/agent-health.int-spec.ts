import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SafeHttpClient } from '@agent-studio/agent-gateway';
import { registry, resetDatabase } from '@agent-studio/database';
import {
  claimProbe,
  dueAgents,
  outcomeKindOfFailure,
  probeAgent,
  pruneHealthChecks,
  reportInvocationOutcome,
} from '../src';
import { prisma, publishedAgent, redis } from './fixtures';

let server: http.Server;
let base: string;
let mode: 'ok' | 'down' | 'bad' = 'ok';
beforeAll(async () => {
  server = http.createServer((_req, res) => {
    if (mode === 'down') {
      res.writeHead(503);
      res.end();
    } else if (mode === 'bad') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok","protocolVersion":"marketplace-http-v1"}');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
  redis.disconnect();
});
beforeEach(async () => {
  mode = 'ok';
  await resetDatabase(prisma);
  await redis.flushdb();
});

const deps = () => ({
  db: prisma,
  redis,
  client: new SafeHttpClient({ policy: { allowInsecure: true } }),
});
const statusOf = async (agentId: string) =>
  (await prisma.agentHealthState.findUnique({ where: { agentId } }))?.status ?? 'UNKNOWN';

describe('10 REQ-001 健康探测（桩服务）', () => {
  it('新发布 UNKNOWN → 连续 2 次成功 HEALTHY → 单次失败仍 HEALTHY → 连续 3 次失败 OFFLINE 且不可执行 → 恢复 2 次成功 HEALTHY', async () => {
    const { agentId } = await publishedAgent(prisma, { healthUrl: `${base}/health` });
    expect(await registry.healthStateOf(prisma, agentId)).toBe('UNKNOWN');
    const probe = () => probeAgent(deps(), agentId);

    expect((await probe())?.status).toBe('UNKNOWN');
    expect((await probe())?.status).toBe('HEALTHY');

    mode = 'down';
    const once = await probe();
    expect(once).toMatchObject({ ok: false, status: 'HEALTHY', reason: '健康接口返回 HTTP 503' });
    await probe();
    expect((await probe())?.status).toBe('OFFLINE');
    const blocked = await registry.resolveExecutableVersion(prisma, agentId);
    expect(blocked).toEqual({ ok: false, reason: 'OFFLINE' });

    mode = 'ok';
    expect((await probe())?.status).toBe('OFFLINE');
    expect((await probe())?.status).toBe('HEALTHY');
    expect((await registry.resolveExecutableVersion(prisma, agentId)).ok).toBe(true);

    const checks = await prisma.agentHealthCheck.findMany({
      where: { agentId },
      orderBy: { observedAt: 'asc' },
    });
    expect(checks.map((c) => c.status)).toEqual([
      'UNKNOWN',
      'HEALTHY',
      'HEALTHY',
      'HEALTHY',
      'OFFLINE',
      'OFFLINE',
      'HEALTHY',
    ]);
    expect(checks.every((c) => c.latencyMs >= 0)).toBe(true);
    const state = await prisma.agentHealthState.findUniqueOrThrow({ where: { agentId } });
    expect(state.reason).toBeNull();
  });

  it('健康接口格式不对、地址被出站策略拒绝都算失败，并记录原因', async () => {
    mode = 'bad';
    const { agentId } = await publishedAgent(prisma, { healthUrl: `${base}/health` });
    expect((await probeAgent(deps(), agentId))?.reason).toContain('{"status":"ok"}');
    const secure = { ...deps(), client: new SafeHttpClient({ policy: { allowInsecure: false } }) };
    const r = await probeAgent(secure, agentId);
    expect(r?.ok).toBe(false);
    expect(r?.reason).toBeTruthy();
  });

  it('真实调用错误率超阈值 → DEGRADED；成功调用恢复后探测回到 HEALTHY；输入被拒等不计入', async () => {
    const { agentId, versionId } = await publishedAgent(prisma, { healthUrl: `${base}/health` });
    await probeAgent(deps(), agentId);
    await probeAgent(deps(), agentId);
    expect(await statusOf(agentId)).toBe('HEALTHY');
    expect(outcomeKindOfFailure({ class: 'FAILED_PERMANENT', code: 'AGENT_INPUT_REJECTED' })).toBe(
      'ignored',
    );
    expect(outcomeKindOfFailure({ class: 'UNKNOWN', code: 'AGENT_TIMEOUT' })).toBe('error');
    for (let i = 0; i < 3; i += 1)
      await reportInvocationOutcome(deps(), {
        agentId,
        agentVersionId: versionId,
        kind: 'success',
      });
    for (let i = 0; i < 2; i += 1)
      await reportInvocationOutcome(deps(), { agentId, agentVersionId: versionId, kind: 'error' });
    expect(await statusOf(agentId)).toBe('DEGRADED');
    const state = await prisma.agentHealthState.findUniqueOrThrow({ where: { agentId } });
    expect(state.reason).toContain('真实调用错误率 40%');
    expect(
      await reportInvocationOutcome(deps(), {
        agentId,
        agentVersionId: versionId,
        kind: 'ignored',
      }),
    ).toBeNull();
    for (let i = 0; i < 10; i += 1)
      await reportInvocationOutcome(deps(), {
        agentId,
        agentVersionId: versionId,
        kind: 'success',
      });
    expect((await probeAgent(deps(), agentId))?.status).toBe('HEALTHY');
  });

  it('发布新版本后健康从 UNKNOWN 重新开始，旧版本的探测不计入', async () => {
    const { agentId, versionId } = await publishedAgent(prisma, { healthUrl: `${base}/health` });
    await probeAgent(deps(), agentId);
    await probeAgent(deps(), agentId);
    expect(await statusOf(agentId)).toBe('HEALTHY');
    await prisma.agentVersion.update({ where: { id: versionId }, data: { status: 'SUPERSEDED' } });
    const v2 = await prisma.agentVersion.create({
      data: {
        agentId,
        version: 2,
        snapshot: {},
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'free',
        priceCredits: 0,
        limits: { maxConcurrency: 1 },
        dataPolicy: 'task-input-only',
        endpoint: {
          create: {
            agentId,
            executeUrl: `${base}/run`,
            healthUrl: `${base}/health`,
            host: '127.0.0.1',
          },
        },
      },
    });
    // 旧版本离线：发布新版本后，在新版本被探测之前不应继续挡住调用
    await prisma.agentHealthState.update({ where: { agentId }, data: { status: 'OFFLINE' } });
    await prisma.agent.update({ where: { id: agentId }, data: { currentVersionId: v2.id } });
    expect(await registry.healthStateOf(prisma, agentId)).toBe('UNKNOWN');
    expect((await probeAgent(deps(), agentId))?.status).toBe('UNKNOWN');
    expect((await probeAgent(deps(), agentId))?.status).toBe('HEALTHY');
  });

  it('调度：只列出到期的 PUBLISHED/PAUSED Agent；按到期时间认领周期，推迟 60 秒 ± 10%；同一周期重复或重放认领不到', async () => {
    const a = await publishedAgent(prisma);
    const b = await publishedAgent(prisma);
    const disabled = await publishedAgent(prisma);
    await prisma.agent.update({
      where: { id: disabled.agentId },
      data: { status: 'DISABLED', disabledFromStatus: 'PUBLISHED' },
    });
    await prisma.agent.update({ where: { id: b.agentId }, data: { status: 'PAUSED' } });
    const due = await dueAgents(prisma);
    expect(due.map((d) => d.agentId).sort()).toEqual([a.agentId, b.agentId].sort());
    // 只读不认领：入队失败时下一次扫描仍能找到
    expect((await dueAgents(prisma)).length).toBe(2);
    const cycle = due.find((d) => d.agentId === a.agentId)!;
    const next = await claimProbe(prisma, a.agentId, cycle.due);
    expect(next).not.toBeNull();
    const delay = next!.getTime() - Date.now();
    expect(delay).toBeGreaterThan(50_000);
    expect(delay).toBeLessThan(67_000);
    expect(await claimProbe(prisma, a.agentId, cycle.due)).toBeNull();
    expect((await dueAgents(prisma)).map((d) => d.agentId)).toEqual([b.agentId]);
    expect(await probeAgent(deps(), disabled.agentId)).toBeNull();
  });

  it('CR：旧版本迟到的探测与调用结果只保留历史，不覆盖新版本的状态；调用错误窗口按版本区分', async () => {
    const { agentId, versionId } = await publishedAgent(prisma, { healthUrl: `${base}/health` });
    for (let i = 0; i < 2; i += 1)
      await reportInvocationOutcome(deps(), { agentId, agentVersionId: versionId, kind: 'error' });
    for (let i = 0; i < 3; i += 1)
      await reportInvocationOutcome(deps(), {
        agentId,
        agentVersionId: versionId,
        kind: 'success',
      });
    // 发布 v2，并让 v2 进入 OFFLINE
    await prisma.agentVersion.update({ where: { id: versionId }, data: { status: 'SUPERSEDED' } });
    const v2 = await prisma.agentVersion.create({
      data: {
        agentId,
        version: 2,
        snapshot: {},
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'free',
        priceCredits: 0,
        limits: { maxConcurrency: 1 },
        dataPolicy: 'task-input-only',
        endpoint: {
          create: {
            agentId,
            executeUrl: `${base}/run`,
            healthUrl: `${base}/health`,
            host: '127.0.0.1',
          },
        },
      },
    });
    await prisma.agent.update({ where: { id: agentId }, data: { currentVersionId: v2.id } });
    // v2 两次成功 → HEALTHY：v1 的错误窗口（40%）不被继承
    await probeAgent(deps(), agentId);
    expect((await probeAgent(deps(), agentId))?.status).toBe('HEALTHY');
    mode = 'down';
    for (let i = 0; i < 3; i += 1) await probeAgent(deps(), agentId);
    expect(await statusOf(agentId)).toBe('OFFLINE');
    // v1 迟到的调用结果：不改变 v2 的状态
    expect(
      await reportInvocationOutcome(deps(), {
        agentId,
        agentVersionId: versionId,
        kind: 'success',
      }),
    ).toBeNull();
    const state = await prisma.agentHealthState.findUniqueOrThrow({ where: { agentId } });
    expect(state).toMatchObject({ status: 'OFFLINE', agentVersionId: v2.id });
    expect(await registry.healthStateOf(prisma, agentId)).toBe('OFFLINE');
  });

  it('原始探测记录保留 7 天', async () => {
    const { agentId, versionId } = await publishedAgent(prisma);
    const old = new Date(Date.now() - 8 * 86_400_000);
    await prisma.agentHealthCheck.createMany({
      data: [
        {
          agentId,
          agentVersionId: versionId,
          ok: true,
          status: 'HEALTHY',
          latencyMs: 1,
          observedAt: old,
        },
        { agentId, agentVersionId: versionId, ok: true, status: 'HEALTHY', latencyMs: 1 },
      ],
    });
    expect(await pruneHealthChecks(prisma)).toBe(1);
    expect(await prisma.agentHealthCheck.count()).toBe(1);
  });
});
