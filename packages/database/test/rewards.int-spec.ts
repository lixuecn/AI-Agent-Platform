import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { CreditsError } from '../src/errors';
import * as rewards from '../src/repositories/rewards';
import { resetDatabase } from '../src/test-utils/reset';
import { pricedVersion } from './pricing-fixtures';
import { makeDeveloper } from './registry-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
afterAll(() => prisma.$disconnect());

/**
 * 16 TASK-001.02 给奖励流水补了任务、报价项外键：每个用例前建一个真实的报价与任务，
 * 并预生成一批报价项 ID（`qid()` 依次取用）。
 */
let pool: string[] = [];
let poolJobId = '';
const qid = () => pool.pop()!;
beforeEach(async () => {
  await resetDatabase(prisma);
  const dev = await makeDeveloper(prisma);
  const v = await pricedVersion(prisma, dev.id, 1, { name: 'pool' });
  const quote = await prisma.quote.create({
    data: {
      ownerId: dev.id,
      title: 't',
      description: 'd',
      mode: 'AGENT',
      input: {},
      attachmentIds: [],
      inputDigest: 'x',
      budgetCredits: 1,
      serviceCredits: 1,
      platformFee: 0,
      total: 1,
      feeRuleVersion: 1,
      dataRecipients: [],
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  pool = Array.from({ length: 80 }, () => randomUUID());
  await prisma.quoteItem.createMany({
    data: pool.map((id, i) => ({
      id,
      quoteId: quote.id,
      subtaskKey: `s${i}`,
      capabilityId: 'text.copywrite',
      agentId: v.agentId,
      agentVersionId: v.versionId,
      priceVersionId: v.priceVersionId,
      serviceCredits: 1,
    })),
  });
  poolJobId = (
    await prisma.job.create({
      data: {
        ownerId: dev.id,
        title: 't',
        description: 'd',
        mode: 'AGENT',
        input: {},
        budgetCredits: 1,
        quoteId: quote.id,
      },
    })
  ).id;
});

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: unknown) => (e instanceof CreditsError ? e.code : String((e as Error).message ?? e)),
  );

const balanceOf = async (developerId: string) =>
  Number(
    (await prisma.developerRewardAccount.findUnique({ where: { developerId } }))?.balance ?? 0n,
  );

describe('11 REQ-004 贡献奖励', () => {
  it('按服务费发放给对应 Agent 的开发者；免费服务不产生流水；流水记录来源', async () => {
    const [a, b] = [await makeDeveloper(prisma), await makeDeveloper(prisma)];
    const va = await pricedVersion(prisma, a.id, 100);
    const vb = await pricedVersion(prisma, b.id, 120);
    const vf = await pricedVersion(prisma, b.id, 0);
    const jobId = poolJobId;
    const items = [
      { quoteItemId: qid(), agentVersionId: va.versionId, serviceCredits: 100, jobId },
      { quoteItemId: qid(), agentVersionId: vb.versionId, serviceCredits: 120, jobId },
      { quoteItemId: qid(), agentVersionId: vf.versionId, serviceCredits: 0, jobId },
    ];
    const res = await rewards.grantRewards(prisma, items);
    expect(res).toHaveLength(2);
    expect(res.every((r) => r.created)).toBe(true);
    expect(await balanceOf(a.id)).toBe(100);
    expect(await balanceOf(b.id)).toBe(120);
    const row = await prisma.developerRewardLedger.findUniqueOrThrow({
      where: { businessKey: rewards.rewardKey(items[1]!.quoteItemId) },
    });
    expect(row).toMatchObject({
      developerId: b.id,
      type: 'GRANT',
      rewardPoints: 120,
      agentId: vb.agentId,
      agentVersionId: vb.versionId,
      jobId,
      serviceCredits: 120,
    });
    // 奖励比例
    const half = await rewards.grantRewards(
      prisma,
      [{ quoteItemId: qid(), agentVersionId: va.versionId, serviceCredits: 99 }],
      { ratioBps: 5000 },
    );
    expect(half[0]!.ledger.rewardPoints).toBe(49);
    expect(await rewards.reconcileRewards(prisma)).toEqual([]);
  });

  it('重复验收或重复结算事件只发放一次（含并发）；同一报价项参数不同被拒绝', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 80);
    const item = { quoteItemId: qid(), agentVersionId: v.versionId, serviceCredits: 80 };
    const workers = [0, 1, 2].map(() => createPrismaClient(process.env.DATABASE_URL_TEST!));
    try {
      const results = await Promise.all(workers.map((w) => rewards.grantRewards(w, [item])));
      expect(results.flat().filter((r) => r.created)).toHaveLength(1);
    } finally {
      await Promise.all(workers.map((w) => w.$disconnect()));
    }
    const again = await rewards.grantRewards(prisma, [item]);
    expect(again[0]!.created).toBe(false);
    expect(await balanceOf(dev.id)).toBe(80);
    expect(await prisma.developerRewardLedger.count()).toBe(1);
    expect(await codeOf(rewards.grantRewards(prisma, [{ ...item, serviceCredits: 90 }]))).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
  });

  it('争议改判：冲正流水撤销奖励（原流水保留），只冲正一次，余额正确', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 100);
    const [q1, q2] = [qid(), qid()];
    await rewards.grantRewards(prisma, [
      { quoteItemId: q1, agentVersionId: v.versionId, serviceCredits: 100 },
      { quoteItemId: q2, agentVersionId: v.versionId, serviceCredits: 100 },
    ]);
    const r = await rewards.reverseReward(prisma, {
      quoteItemId: q1,
      reasonCode: 'DISPUTE_OVERTURNED',
      note: '用户 a@example.com 申诉：输出与约定不符',
    });
    expect(r.created).toBe(true);
    expect(r.ledger).toMatchObject({
      type: 'REVERSAL',
      rewardPoints: -100,
      reasonCode: 'DISPUTE_OVERTURNED',
      reason: '用户 a@example.com 申诉：输出与约定不符',
    });
    // 大小写不同的同一报价项仍是同一笔冲正
    expect(
      (
        await rewards.reverseReward(prisma, {
          quoteItemId: q1.toUpperCase(),
          reasonCode: 'ADMIN_CORRECTION',
        })
      ).created,
    ).toBe(false);
    expect(await balanceOf(dev.id)).toBe(100);
    expect(await prisma.developerRewardLedger.count()).toBe(3);
    expect(
      await codeOf(
        rewards.reverseReward(prisma, {
          quoteItemId: randomUUID(),
          reasonCode: 'ADMIN_CORRECTION',
        }),
      ),
    ).toBe('REWARD_NOT_FOUND');
    expect(
      await codeOf(
        rewards.reverseReward(prisma, {
          quoteItemId: q2,
          reasonCode: 'FREE_TEXT' as 'ADMIN_CORRECTION',
        }),
      ),
    ).toBe('INVALID_AMOUNT');
    expect(await rewards.reconcileRewards(prisma)).toEqual([]);
  });

  it('流水只能追加；余额不能为负；发放与冲正的符号受约束', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 10);
    const [r] = await rewards.grantRewards(prisma, [
      { quoteItemId: qid(), agentVersionId: v.versionId, serviceCredits: 10 },
    ]);
    expect(
      await codeOf(
        prisma.developerRewardLedger.update({
          where: { id: r!.ledger.id },
          data: { rewardPoints: 1 },
        }),
      ),
    ).toMatch(/append-only/);
    expect(
      await codeOf(prisma.developerRewardLedger.delete({ where: { id: r!.ledger.id } })),
    ).toMatch(/append-only/);
    expect(
      await codeOf(
        prisma.developerRewardAccount.update({
          where: { developerId: dev.id },
          data: { balance: -1 },
        }),
      ),
    ).toMatch(/balance_non_negative/);
    expect(
      await codeOf(
        prisma.developerRewardLedger.create({
          data: { developerId: dev.id, businessKey: 'neg', type: 'GRANT', rewardPoints: -5 },
        }),
      ),
    ).toMatch(/developer_reward_ledger_sign/);
  });
});

describe('11 CR：奖励幂等与位宽', () => {
  it('大小写不同的同一报价项只发放一次（串行与并发）；数据库部分唯一索引兜底', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 40);
    const q = qid();
    const forms = [q, q.toUpperCase(), q.replace(/[a-f]/g, (c) => c.toUpperCase())];
    const workers = forms.map(() => createPrismaClient(process.env.DATABASE_URL_TEST!));
    try {
      const results = await Promise.all(
        workers.map((w, i) =>
          rewards.grantRewards(w, [
            { quoteItemId: forms[i]!, agentVersionId: v.versionId, serviceCredits: 40 },
          ]),
        ),
      );
      expect(results.flat().filter((r) => r.created)).toHaveLength(1);
    } finally {
      await Promise.all(workers.map((w) => w.$disconnect()));
    }
    expect(await balanceOf(dev.id)).toBe(40);
    // 绕过业务键直接写入同一报价项的第二笔发放，被部分唯一索引拒绝
    expect(
      await codeOf(
        prisma.developerRewardLedger.create({
          data: {
            developerId: dev.id,
            businessKey: 'bypass',
            type: 'GRANT',
            rewardPoints: 40,
            quoteItemId: q,
          },
        }),
      ),
    ).toMatch(/Unique constraint/);
    expect(
      await codeOf(
        rewards.grantRewards(prisma, [
          { quoteItemId: 'not-a-uuid', agentVersionId: v.versionId, serviceCredits: 1 },
        ]),
      ),
    ).toBe('INVALID_AMOUNT');
  });

  it('同一开发者多个报价项以相反顺序并发重放，不死锁且各只发放一次', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 10);
    const items = Array.from({ length: 6 }, () => ({
      quoteItemId: qid(),
      agentVersionId: v.versionId,
      serviceCredits: 10,
    }));
    const workers = [0, 1, 2, 3].map(() => createPrismaClient(process.env.DATABASE_URL_TEST!));
    try {
      for (let round = 0; round < 3; round += 1) {
        const batch = items.map((i) => ({ ...i, quoteItemId: qid() }));
        const results = await Promise.all(
          workers.map((w, i) => rewards.grantRewards(w, i % 2 ? [...batch].reverse() : batch)),
        );
        expect(results.flat().filter((r) => r.created)).toHaveLength(batch.length);
      }
    } finally {
      await Promise.all(workers.map((w) => w.$disconnect()));
    }
    expect(await balanceOf(dev.id)).toBe(3 * 6 * 10);
    expect(await rewards.reconcileRewards(prisma)).toEqual([]);
  });

  it('CR2：同一开发者部分重叠的批次（[A,B] 与 [B]、[B,C] 等）并发发放，不死锁且各只发放一次', async () => {
    const dev = await makeDeveloper(prisma);
    const other = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 10);
    const vo = await pricedVersion(prisma, other.id, 10);
    const workers = [0, 1, 2, 3].map(() => createPrismaClient(process.env.DATABASE_URL_TEST!));
    try {
      for (let round = 0; round < 5; round += 1) {
        const [a, b, c] = [qid(), qid(), qid()].sort();
        const it = (q: string, version = v.versionId) => ({
          quoteItemId: q,
          agentVersionId: version,
          serviceCredits: 10,
        });
        const batches = [
          [it(a!), it(b!)],
          [it(b!)],
          [it(c!), it(b!), it(qid(), vo.versionId)],
          [it(a!), it(c!)],
        ];
        const results = await Promise.all(
          workers.map((w, i) => rewards.grantRewards(w, batches[i]!)),
        );
        expect(
          results.flat().filter((r) => r.created && r.ledger.developerId === dev.id),
        ).toHaveLength(3);
      }
    } finally {
      await Promise.all(workers.map((w) => w.$disconnect()));
    }
    expect(await balanceOf(dev.id)).toBe(5 * 3 * 10);
    expect(await balanceOf(other.id)).toBe(5 * 10);
    expect(await rewards.reconcileRewards(prisma)).toEqual([]);
  });

  it('CR2：旧格式（大写 UUID）业务键的发放仍可按报价项重放与冲正', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 30);
    const q = qid();
    // 模拟规范化之前写入的流水：业务键为大写形式
    await prisma.developerRewardAccount.create({ data: { developerId: dev.id, balance: 30n } });
    await prisma.developerRewardLedger.create({
      data: {
        developerId: dev.id,
        businessKey: `reward:${q.toUpperCase()}`,
        type: 'GRANT',
        rewardPoints: 30,
        agentId: v.agentId,
        agentVersionId: v.versionId,
        quoteItemId: q,
        serviceCredits: 30,
      },
    });
    const replay = await rewards.grantRewards(prisma, [
      { quoteItemId: q, agentVersionId: v.versionId, serviceCredits: 30 },
    ]);
    expect(replay[0]).toMatchObject({ created: false, ledger: { rewardPoints: 30 } });
    const rev = await rewards.reverseReward(prisma, {
      quoteItemId: q,
      reasonCode: 'ADMIN_CORRECTION',
    });
    expect(rev.created).toBe(true);
    expect(await balanceOf(dev.id)).toBe(0);
    expect(await rewards.reconcileRewards(prisma)).toEqual([]);
  });

  it('累计余额超过 32 位整数仍可发放与对账', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 100_000);
    await prisma.developerRewardAccount.create({
      data: { developerId: dev.id, balance: 2_147_483_000n },
    });
    // 对应的历史流水（直接写入，模拟长期累计）
    await prisma.developerRewardLedger.create({
      data: {
        developerId: dev.id,
        businessKey: 'history',
        type: 'GRANT',
        rewardPoints: 2_147_483_000,
      },
    });
    await rewards.grantRewards(prisma, [
      { quoteItemId: qid(), agentVersionId: v.versionId, serviceCredits: 100_000 },
    ]);
    expect(await balanceOf(dev.id)).toBe(2_147_583_000);
    expect(await rewards.reconcileRewards(prisma)).toEqual([]);
  });
});

describe('11 REQ-005 奖励对账（第一段）', () => {
  it('人为制造流水缺失或余额不符后，对账报告差异', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 50);
    await rewards.grantRewards(prisma, [
      { quoteItemId: qid(), agentVersionId: v.versionId, serviceCredits: 50 },
    ]);
    expect(await rewards.reconcileRewards(prisma)).toEqual([]);
    // 余额被直接改动（流水缺失）
    await prisma.developerRewardAccount.update({
      where: { developerId: dev.id },
      data: { balance: 70 },
    });
    expect(await rewards.reconcileRewards(prisma)).toEqual([
      { developerId: dev.id, balance: 70, ledgerBalance: 50 },
    ]);
    // 有流水但没有账户
    const other = await makeDeveloper(prisma);
    await prisma.developerRewardLedger.create({
      data: { developerId: other.id, businessKey: 'orphan', type: 'GRANT', rewardPoints: 5 },
    });
    expect(await rewards.reconcileRewards(prisma)).toContainEqual({
      developerId: other.id,
      balance: 0,
      ledgerBalance: 5,
    });
  });
});
