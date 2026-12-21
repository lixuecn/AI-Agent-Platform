import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient, resetDatabase } from '@agent-studio/database';
import {
  acquireLease,
  assertFence,
  concurrencyLimit,
  expireStaleLeases,
  LeaseError,
  leaseOccupancy,
  releaseLease,
  releaseReconciledLease,
  renewLease,
} from '../src';
import { prisma, publishedAgent, redis } from './fixtures';

afterAll(async () => {
  await prisma.$disconnect();
  redis.disconnect();
});
beforeEach(() => resetDatabase(prisma));

const codeOf = async (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: unknown) => (e instanceof LeaseError ? e.code : String(e)),
  );

describe('10 REQ-002 并发租约', () => {
  it('3 个 Worker（独立连接）同时为 maxConcurrency=2 的 Agent 获取租约：恰好 2 个成功，其余满载（AT-18）', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 2 });
    const workers = [0, 1, 2].map(() => createPrismaClient(process.env.DATABASE_URL_TEST!));
    try {
      for (let round = 0; round < 3; round += 1) {
        await prisma.serviceLease.deleteMany();
        const results = await Promise.all(
          workers.map((w, i) =>
            codeOf(acquireLease(w, { agentId, invocationId: `inv-${round}-${i}`, ttlMs: 30_000 })),
          ),
        );
        expect(results.filter((r) => r === 'OK')).toHaveLength(2);
        expect(results.filter((r) => r === 'SATURATED')).toHaveLength(1);
        expect((await leaseOccupancy(prisma, agentId)).current).toBe(2);
      }
    } finally {
      await Promise.all(workers.map((w) => w.$disconnect()));
    }
  });

  it('上限取 min(版本声明, 平台上限 20)；fencing token 单调递增；同一调用不能重复持有', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 50 });
    expect(await concurrencyLimit(prisma, agentId)).toBe(20);
    const a = await acquireLease(prisma, { agentId, invocationId: 'a', ttlMs: 30_000 });
    const b = await acquireLease(prisma, { agentId, invocationId: 'b', ttlMs: 30_000 });
    expect(b.fencingToken).toBeGreaterThan(a.fencingToken);
    expect(await codeOf(acquireLease(prisma, { agentId, invocationId: 'a', ttlMs: 1000 }))).toBe(
      'LEASE_HELD',
    );
  });

  it('续期与释放只允许持有者；释放幂等；释放后重新获取得到新 token，旧 token 被拒绝', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 1 });
    const first = await acquireLease(prisma, { agentId, invocationId: 'inv', ttlMs: 30_000 });
    expect(await codeOf(renewLease(prisma, 'inv', first.fencingToken + 1n, 60_000))).toBe(
      'STALE_LEASE',
    );
    await renewLease(prisma, 'inv', first.fencingToken, 60_000);
    await releaseLease(prisma, 'inv', first.fencingToken);
    await releaseLease(prisma, 'inv', first.fencingToken); // 幂等
    const second = await acquireLease(prisma, { agentId, invocationId: 'inv', ttlMs: 30_000 });
    expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
    expect(await codeOf(renewLease(prisma, 'inv', first.fencingToken, 60_000))).toBe('STALE_LEASE');
    expect(await codeOf(releaseLease(prisma, 'inv', first.fencingToken))).toBe('STALE_LEASE');
    expect((await leaseOccupancy(prisma, agentId)).current).toBe(1);
  });

  it('fencing 写入检查：当前 token 通过；旧 token 与已过期租约的写入被拒绝', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 2 });
    const old = await acquireLease(prisma, { agentId, invocationId: 'inv', ttlMs: 30_000 });
    await releaseLease(prisma, 'inv', old.fencingToken);
    const cur = await acquireLease(prisma, { agentId, invocationId: 'inv', ttlMs: 30_000 });
    await prisma.$transaction((tx) => assertFence(tx, 'inv', cur.fencingToken));
    expect(
      await codeOf(prisma.$transaction((tx) => assertFence(tx, 'inv', old.fencingToken))),
    ).toBe('STALE_LEASE');
    const short = await acquireLease(prisma, { agentId, invocationId: 'short', ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(
      await codeOf(prisma.$transaction((tx) => assertFence(tx, 'short', short.fencingToken))),
    ).toBe('STALE_LEASE');
  });

  it('异步受理后保留占用到截止时间，直到终态释放；过期转为待核对且继续占用，核对后释放', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 1 });
    const lease = await acquireLease(prisma, { agentId, invocationId: 'async', ttlMs: 30_000 });
    // 202 受理：Worker slot 释放，但 Agent 占用保留到任务截止
    await renewLease(prisma, 'async', lease.fencingToken, new Date(Date.now() + 3_600_000));
    // 13 CR 第 2 轮 I-02：晚到的心跳续期只延长不缩短
    const kept = await renewLease(prisma, 'async', lease.fencingToken, 60_000);
    expect(kept.getTime()).toBeGreaterThan(Date.now() + 3_500_000);
    const row = await prisma.serviceLease.findUniqueOrThrow({ where: { invocationId: 'async' } });
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3_500_000);
    expect(await codeOf(acquireLease(prisma, { agentId, invocationId: 'next', ttlMs: 1000 }))).toBe(
      'SATURATED',
    );
    // 模拟截止时间已过：清理后进入待核对，仍然占用
    await prisma.serviceLease.update({
      where: { invocationId: 'async' },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await expireStaleLeases(prisma);
    expect(expired).toEqual([{ invocationId: 'async', agentId, fencingToken: lease.fencingToken }]);
    expect(await leaseOccupancy(prisma, agentId)).toEqual({ current: 1, pendingReconcile: 1 });
    expect(await codeOf(acquireLease(prisma, { agentId, invocationId: 'next', ttlMs: 1000 }))).toBe(
      'SATURATED',
    );
    expect(await codeOf(renewLease(prisma, 'async', lease.fencingToken, 1000))).toBe('STALE_LEASE');
    expect(await expireStaleLeases(prisma)).toEqual([]);
    // CR：原持有者不能用普通释放清除待核对的占用（远程可能仍在执行）
    expect(await codeOf(releaseLease(prisma, 'async', lease.fencingToken))).toBe('STALE_LEASE');
    expect((await leaseOccupancy(prisma, agentId)).current).toBe(1);
    // 13 核对出终态后经核对释放
    await releaseReconciledLease(prisma, 'async', lease.fencingToken);
    await releaseReconciledLease(prisma, 'async', lease.fencingToken); // 幂等
    expect(await leaseOccupancy(prisma, agentId)).toEqual({ current: 0, pendingReconcile: 0 });
    expect(await codeOf(acquireLease(prisma, { agentId, invocationId: 'next', ttlMs: 1000 }))).toBe(
      'OK',
    );
  });

  it('CR：过期后、清理前不能续期或释放，fencing 检查同样拒绝', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 2 });
    const lease = await acquireLease(prisma, { agentId, invocationId: 'late', ttlMs: 30_000 });
    await prisma.serviceLease.update({
      where: { invocationId: 'late' },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await codeOf(renewLease(prisma, 'late', lease.fencingToken, 60_000))).toBe(
      'STALE_LEASE',
    );
    expect(
      await codeOf(prisma.$transaction((tx) => assertFence(tx, 'late', lease.fencingToken))),
    ).toBe('STALE_LEASE');
    expect(await codeOf(releaseLease(prisma, 'late', lease.fencingToken))).toBe('STALE_LEASE');
    const row = await prisma.serviceLease.findUniqueOrThrow({ where: { invocationId: 'late' } });
    expect(row.status).toBe('ACTIVE');
    // 续期的新截止时间也必须在未来
    const fresh = await acquireLease(prisma, { agentId, invocationId: 'fresh', ttlMs: 30_000 });
    expect(
      await codeOf(renewLease(prisma, 'fresh', fresh.fencingToken, new Date(Date.now() - 1))),
    ).toBe('STALE_LEASE');
  });

  it('CR2：事务在租约过期前开始、等到过期后再续期、fencing、释放，均被拒绝（按实际时间而非事务开始时间）', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 2 });
    const lease = await acquireLease(prisma, { agentId, invocationId: 'slow', ttlMs: 30_000 });
    await prisma.serviceLease.update({
      where: { invocationId: 'slow' },
      data: { expiresAt: new Date(Date.now() + 800) },
    });
    const inLateTx = (op: (tx: Parameters<typeof assertFence>[0]) => Promise<unknown>) =>
      codeOf(
        prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT now()`; // 事务在过期前开始，now() 固定为此刻
            await new Promise((r) => setTimeout(r, 1200));
            return op(tx);
          },
          { timeout: 10_000 },
        ),
      );
    const results = await Promise.all([
      inLateTx((tx) => renewLease(tx, 'slow', lease.fencingToken, 60_000)),
      inLateTx((tx) => assertFence(tx, 'slow', lease.fencingToken)),
      inLateTx((tx) => releaseLease(tx, 'slow', lease.fencingToken)),
    ]);
    expect(results).toEqual(['STALE_LEASE', 'STALE_LEASE', 'STALE_LEASE']);
    const row = await prisma.serviceLease.findUniqueOrThrow({ where: { invocationId: 'slow' } });
    expect(row.status).toBe('ACTIVE');
    expect(row.expiresAt.getTime()).toBeLessThan(Date.now());
  });

  it('CR：大小写不同的同一 Agent ID 并发获取，仍不越限', async () => {
    const { agentId } = await publishedAgent(prisma, { maxConcurrency: 1 });
    const workers = [0, 1].map(() => createPrismaClient(process.env.DATABASE_URL_TEST!));
    try {
      for (let round = 0; round < 3; round += 1) {
        await prisma.serviceLease.deleteMany();
        const results = await Promise.all([
          codeOf(acquireLease(workers[0]!, { agentId, invocationId: `l-${round}`, ttlMs: 30_000 })),
          codeOf(
            acquireLease(workers[1]!, {
              agentId: agentId.toUpperCase(),
              invocationId: `u-${round}`,
              ttlMs: 30_000,
            }),
          ),
        ]);
        expect(results.sort()).toEqual(['OK', 'SATURATED']);
      }
    } finally {
      await Promise.all(workers.map((w) => w.$disconnect()));
    }
  });

  it('没有发布版本的 Agent 不能获取租约', async () => {
    const { developerId } = await publishedAgent(prisma);
    const { id: agentId } = await prisma.agent.create({
      data: { developerId, name: '草稿', draft: {} },
    });
    expect(await codeOf(acquireLease(prisma, { agentId, invocationId: 'x', ttlMs: 1000 }))).toBe(
      'NO_VERSION',
    );
  });
});
