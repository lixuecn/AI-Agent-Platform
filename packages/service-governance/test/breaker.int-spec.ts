import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SafeHttpClient } from '@agent-studio/agent-gateway';
import { BREAKER_LIMITS } from '@agent-studio/contracts';
import { pricing, resetDatabase } from '@agent-studio/database';
import {
  claimBreaker,
  dueBreakerProbes,
  evaluateBreaker,
  matchAgents,
  probeBreaker,
  recordCallOutcome,
} from '../src';
import { prisma, publishedAgent, redis } from './fixtures';

let server: http.Server;
let base: string;
let healthy = true;
beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
    res.end(healthy ? '{"status":"ok"}' : '{}');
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
  healthy = true;
  await resetDatabase(prisma);
  await pricing.ensureDefaultFeeRule(prisma);
});

const deps = () => ({ db: prisma, client: new SafeHttpClient({ policy: { allowInsecure: true } }) });

/** 桩服务：已发布、声明 text.copywrite 能力 */
function stubAgent() {
  return publishedAgent(prisma, { healthUrl: `${base}/health`, capabilityId: 'text.copywrite' });
}

async function outcome(agentId: string, status: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN', code?: string) {
  const invocationId = randomUUID();
  await prisma.$transaction((tx) =>
    recordCallOutcome(tx, { invocationId, agentId, status, code: code ?? null }),
  );
  return invocationId;
}

/** 把冷却截止时刻拨到过去（不等真实的 2 分钟） */
const expireCooldown = (agentId: string) =>
  prisma.agentBreaker.update({
    where: { agentId },
    data: { openUntil: new Date(Date.now() - 1000) },
  });

const match = (excludeAgentIds?: string[]) =>
  matchAgents(prisma, {
    requiredCapabilities: ['text.copywrite'],
    budgetCredits: 1000,
    ...(excludeAgentIds ? { excludeAgentIds } : {}),
  });

describe('21 REQ-001 熔断器（AT-33）', () => {
  it('连续 5 次失败 → OPEN、匹配不再返回 → 冷却后健康探测成功 HALF_OPEN → 1 个探测调用成功 → CLOSED', async () => {
    const { agentId } = await stubAgent();
    expect((await match()).byCapability[0]!.candidates.map((c) => c.agentId)).toEqual([agentId]);

    for (let i = 0; i < 4; i++) await outcome(agentId, 'FAILED', 'AGENT_SERVER_ERROR');
    expect(await evaluateBreaker(prisma, agentId)).toBe('CLOSED');
    // 不计入的失败（输入被拒）不打断也不增加连续计数
    await outcome(agentId, 'FAILED', 'AGENT_INPUT_REJECTED');
    expect(await evaluateBreaker(prisma, agentId)).toBe('CLOSED');
    await outcome(agentId, 'UNKNOWN', 'AGENT_NETWORK_ERROR');
    expect(await evaluateBreaker(prisma, agentId)).toBe('OPEN');
    // 评估任务随结果写入一起投递（Outbox）
    expect(await prisma.outboxEvent.count({ where: { topic: 'agent-breaker' } })).toBe(5);

    const r = await match();
    expect(r.byCapability[0]!.candidates).toEqual([]);
    expect(r.filtered.CIRCUIT_OPEN).toBe(1);
    expect(await claimBreaker(prisma, agentId, randomUUID())).toBe('open');
    const opened = await prisma.agentBreakerEvent.findFirstOrThrow({
      where: { agentId, toState: 'OPEN' },
    });
    expect(opened.reason).toContain('连续 5 次');
    expect(opened.snapshot).toMatchObject({ consecutiveFailures: 5 });

    // 冷却未到：不探测
    expect(await dueBreakerProbes(prisma)).toEqual([]);
    await expireCooldown(agentId);
    expect(await dueBreakerProbes(prisma)).toEqual([agentId]);
    expect(await probeBreaker(deps(), agentId)).toBe('HALF_OPEN');

    // 半开：只放行一个探测调用（同一调用的重试仍放行），探测中匹配不返回
    const probe = randomUUID();
    expect(await claimBreaker(prisma, agentId, probe)).toBe('ok');
    expect(await claimBreaker(prisma, agentId, probe)).toBe('ok');
    expect(await claimBreaker(prisma, agentId, randomUUID())).toBe('open');
    expect((await match()).filtered.CIRCUIT_OPEN).toBe(1);

    await prisma.$transaction((tx) =>
      recordCallOutcome(tx, { invocationId: probe, agentId, status: 'SUCCEEDED' }),
    );
    expect(await evaluateBreaker(prisma, agentId)).toBe('CLOSED');
    expect((await match()).byCapability[0]!.candidates.map((c) => c.agentId)).toEqual([agentId]);
    // 恢复后旧失败不再计入连续失败
    await outcome(agentId, 'FAILED', 'AGENT_TIMEOUT');
    expect(await evaluateBreaker(prisma, agentId)).toBe('CLOSED');
    const states = await prisma.agentBreakerEvent.findMany({
      where: { agentId },
      orderBy: { createdAt: 'asc' },
      select: { toState: true },
    });
    expect(states.map((s) => s.toState)).toEqual(['OPEN', 'HALF_OPEN', 'CLOSED']);
  });

  it('健康探测失败或探测调用失败 → 重新 OPEN 且冷却翻倍（上限 30 分钟）', async () => {
    const { agentId } = await stubAgent();
    for (let i = 0; i < 5; i++) await outcome(agentId, 'FAILED', 'AGENT_UNREACHABLE');
    expect(await evaluateBreaker(prisma, agentId)).toBe('OPEN');

    healthy = false;
    await expireCooldown(agentId);
    expect(await probeBreaker(deps(), agentId)).toBe('OPEN');
    let b = await prisma.agentBreaker.findUniqueOrThrow({ where: { agentId } });
    expect(b.cooldownMs).toBe(BREAKER_LIMITS.cooldownMs * 2);
    expect(b.openUntil!.getTime()).toBeGreaterThan(Date.now() + 3 * 60_000);

    healthy = true;
    await expireCooldown(agentId);
    expect(await probeBreaker(deps(), agentId)).toBe('HALF_OPEN');
    const probe = randomUUID();
    expect(await claimBreaker(prisma, agentId, probe)).toBe('ok');
    await prisma.$transaction((tx) =>
      recordCallOutcome(tx, {
        invocationId: probe,
        agentId,
        status: 'FAILED',
        code: 'AGENT_SERVER_ERROR',
      }),
    );
    expect(await evaluateBreaker(prisma, agentId)).toBe('OPEN');
    b = await prisma.agentBreaker.findUniqueOrThrow({ where: { agentId } });
    expect(b.cooldownMs).toBe(BREAKER_LIMITS.cooldownMs * 4);
    expect(b.probeInvocationId).toBeNull();

    await prisma.agentBreaker.update({
      where: { agentId },
      data: { cooldownMs: 20 * 60_000, openUntil: new Date(Date.now() - 1000) },
    });
    healthy = false;
    await probeBreaker(deps(), agentId);
    b = await prisma.agentBreaker.findUniqueOrThrow({ where: { agentId } });
    expect(b.cooldownMs).toBe(BREAKER_LIMITS.maxCooldownMs);
  });

  it('5 分钟错误率 ≥ 50%（样本 ≥ 10）→ OPEN；半开探测调用不计入（如输入被拒）时释放探测资格', async () => {
    const { agentId } = await stubAgent();
    for (let i = 0; i < 10; i++)
      await outcome(agentId, i % 2 === 0 ? 'SUCCEEDED' : 'FAILED', 'AGENT_SERVER_ERROR');
    expect(await evaluateBreaker(prisma, agentId)).toBe('OPEN');
    const ev = await prisma.agentBreakerEvent.findFirstOrThrow({ where: { agentId } });
    expect(ev.reason).toContain('错误率 50%');

    await expireCooldown(agentId);
    expect(await probeBreaker(deps(), agentId)).toBe('HALF_OPEN');
    const probe = randomUUID();
    await claimBreaker(prisma, agentId, probe);
    await prisma.$transaction((tx) =>
      recordCallOutcome(tx, {
        invocationId: probe,
        agentId,
        status: 'FAILED',
        code: 'AGENT_INPUT_REJECTED',
      }),
    );
    // 不计入的探测结果也会投递评估，释放资格
    expect(await prisma.outboxEvent.count({ where: { dedupKey: `breaker:${probe}` } })).toBe(1);
    expect(await evaluateBreaker(prisma, agentId)).toBe('HALF_OPEN');
    expect(
      (await prisma.agentBreaker.findUniqueOrThrow({ where: { agentId } })).probeInvocationId,
    ).toBeNull();
    expect(await claimBreaker(prisma, agentId, randomUUID())).toBe('ok');
  });

  it('匹配排除名单：EXCLUDED 计入过滤统计', async () => {
    const a = await stubAgent();
    const b = await stubAgent();
    const r = await match([a.agentId]);
    expect(r.byCapability[0]!.candidates.map((c) => c.agentId)).toEqual([b.agentId]);
    expect(r.filtered.EXCLUDED).toBe(1);
  });
});
