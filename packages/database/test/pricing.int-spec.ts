import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { CreditsError } from '../src/errors';
import * as pricing from '../src/repositories/pricing';
import { resetDatabase } from '../src/test-utils/reset';
import { pricedVersion } from './pricing-fixtures';
import { makeDeveloper } from './registry-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
beforeEach(async () => {
  await resetDatabase(prisma);
  await pricing.ensureDefaultFeeRule(prisma);
});
afterAll(() => prisma.$disconnect());

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: unknown) => (e instanceof CreditsError ? e.code : String((e as Error).message ?? e)),
  );

const versionData = (
  agentId: string,
  version: number,
  priceMode: string,
  priceCredits: number,
) => ({
  agentId,
  version,
  snapshot: {},
  protocolVersion: 'marketplace-http-v1',
  executionMode: 'sync',
  visibility: 'PUBLIC' as const,
  priceMode,
  priceCredits,
  limits: {},
  dataPolicy: 'task-input-only',
});

describe('11 REQ-001 价格版本', () => {
  it('创建版本时自动生成一致的价格版本；显式传入的价格版本必须与版本一致', async () => {
    const dev = await makeDeveloper(prisma);
    const { agentId, priceVersionId } = await pricedVersion(prisma, dev.id, 120);
    expect(
      await prisma.agentPricing.findUniqueOrThrow({ where: { id: priceVersionId } }),
    ).toMatchObject({ agentId, version: 1, mode: 'FIXED', credits: 120 });
    // 显式：与版本不一致（价格不同）被拒绝；一致则通过
    await prisma.agentVersion.updateMany({ where: { agentId }, data: { status: 'SUPERSEDED' } });
    const p2 = await pricing.createPriceVersion(prisma, {
      agentId,
      version: 2,
      mode: 'FIXED',
      credits: 150,
    });
    expect(
      await codeOf(
        prisma.agentVersion.create({
          data: { ...versionData(agentId, 2, 'fixed', 140), priceVersionId: p2.id },
        }),
      ),
    ).toMatch(/does not match/);
    const v2 = await prisma.agentVersion.create({
      data: { ...versionData(agentId, 2, 'fixed', 150), priceVersionId: p2.id },
    });
    expect(v2.priceVersionId).toBe(p2.id);
    // 价格版本不能挂到别的版本号上
    expect(
      await codeOf(
        prisma.agentVersion.create({
          data: { ...versionData(agentId, 3, 'fixed', 150), priceVersionId: p2.id },
        }),
      ),
    ).toMatch(/does not match/);
  });

  it('价格版本与 Agent 版本都不能修改或删除；(agent_id, version) 唯一', async () => {
    const dev = await makeDeveloper(prisma);
    const { agentId, versionId, priceVersionId } = await pricedVersion(prisma, dev.id, 100);
    expect(
      await codeOf(
        prisma.agentPricing.update({ where: { id: priceVersionId }, data: { credits: 1 } }),
      ),
    ).toMatch(/append-only/);
    expect(await codeOf(prisma.agentPricing.delete({ where: { id: priceVersionId } }))).toMatch(
      /append-only/,
    );
    expect(
      await codeOf(
        prisma.$executeRaw`UPDATE agent_versions SET price_version_id = NULL WHERE id = ${versionId}::uuid`,
      ),
    ).toMatch(/immutable/);
    expect(
      await codeOf(
        pricing.createPriceVersion(prisma, { agentId, version: 1, mode: 'FREE', credits: 0 }),
      ),
    ).toMatch(/Unique constraint/);
  });

  it('价格校验：free 为 0，fixed 为 1 到上限；数据库约束同样拒绝', async () => {
    const dev = await makeDeveloper(prisma);
    const { agentId } = await pricedVersion(prisma, dev.id, 0);
    for (const [mode, credits] of [
      ['FREE', 5],
      ['FIXED', 0],
      ['FIXED', 100_001],
    ] as const)
      expect(
        await codeOf(pricing.createPriceVersion(prisma, { agentId, version: 9, mode, credits })),
      ).toBe('INVALID_AMOUNT');
    expect(
      await codeOf(
        prisma.agentPricing.create({ data: { agentId, version: 9, mode: 'FIXED', credits: 0 } }),
      ),
    ).toMatch(/agent_pricing_credits_by_mode/);
    expect(
      await codeOf(
        prisma.agentPricing.create({
          data: { agentId, version: 9, mode: 'FIXED', credits: 100_001 },
        }),
      ),
    ).toMatch(/agent_pricing_credits_by_mode/);
    expect(
      await prisma.agentPricing.create({
        data: { agentId, version: 9, mode: 'FIXED', credits: 100_000 },
      }),
    ).toMatchObject({ credits: 100_000 });
    // 上限约束以 NOT VALID 添加：07 时期冻结的历史高价版本保留原价，只约束新写入
    const [c] = await prisma.$queryRaw<{ convalidated: boolean }[]>`
      SELECT convalidated FROM pg_constraint WHERE conname = 'agent_pricing_credits_by_mode'`;
    expect(c!.convalidated).toBe(false);
    // 版本的 free 报价不能带积分
    expect(
      await codeOf(prisma.agentVersion.create({ data: versionData(agentId, 2, 'free', 10) })),
    ).toMatch(/free agent version/);
  });

  it('新版本改价不影响旧版本的报价（价格随版本冻结）', async () => {
    const dev = await makeDeveloper(prisma);
    const { agentId, versionId: v1 } = await pricedVersion(prisma, dev.id, 100);
    await prisma.agentVersion.updateMany({ where: { agentId }, data: { status: 'SUPERSEDED' } });
    const v2 = await prisma.agentVersion.create({ data: versionData(agentId, 2, 'fixed', 300) });
    const q = await pricing.quote(prisma, [{ agentVersionId: v1 }, { agentVersionId: v2.id }]);
    expect(q.lines.map((l) => l.unitCredits)).toEqual([100, 300]);
    expect(q).toMatchObject({ subtotal: 400, platformFee: 40, total: 440 });
  });
});

describe('11 REQ-002 平台费规则与报价', () => {
  it('按版本冻结的价格报价：PRD 示例 100 + 120 + 80 → 330；免费服务平台费为 0', async () => {
    const dev = await makeDeveloper(prisma);
    const vs = await Promise.all([100, 120, 80].map((c) => pricedVersion(prisma, dev.id, c)));
    const q = await pricing.quote(
      prisma,
      vs.map((v) => ({ agentVersionId: v.versionId })),
    );
    expect(q).toMatchObject({ subtotal: 300, platformFee: 30, total: 330, feeRuleVersion: 1 });
    expect(q.lines[0]).toMatchObject({
      agentId: vs[0]!.agentId,
      priceVersionId: vs[0]!.priceVersionId,
      mode: 'FIXED',
      amount: 100,
    });
    const free = await pricedVersion(prisma, dev.id, 0);
    expect(await pricing.quote(prisma, [{ agentVersionId: free.versionId }])).toMatchObject({
      subtotal: 0,
      platformFee: 0,
      total: 0,
    });
  });

  it('费率版本追加：取生效时间不晚于现在的最新版本；规则不可修改；未配置时报错', async () => {
    const r2 = await pricing.createFeeRule(prisma, { rateBps: 500, minCredits: 2 });
    expect(r2).toEqual({ version: 2, rateBps: 500, minCredits: 2 });
    await pricing.createFeeRule(prisma, {
      rateBps: 2000,
      effectiveFrom: new Date(Date.now() + 3600_000),
    });
    expect(await pricing.currentFeeRule(prisma)).toEqual(r2);
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 700);
    expect(await pricing.quote(prisma, [{ agentVersionId: v.versionId }])).toMatchObject({
      platformFee: 35,
      total: 735,
      feeRuleVersion: 2,
    });
    expect(
      await codeOf(prisma.platformFeeRule.update({ where: { version: 1 }, data: { rateBps: 1 } })),
    ).toMatch(/append-only/);
    expect(await codeOf(pricing.createFeeRule(prisma, { rateBps: 10_001 }))).toBe('INVALID_AMOUNT');
    await resetDatabase(prisma);
    expect(await codeOf(pricing.currentFeeRule(prisma))).toBe('PRICE_NOT_CONFIGURED');
  });

  it('不存在的版本、空报价、非法数量都被拒绝', async () => {
    const dev = await makeDeveloper(prisma);
    const v = await pricedVersion(prisma, dev.id, 10);
    expect(
      await codeOf(
        pricing.quote(prisma, [{ agentVersionId: '00000000-0000-4000-8000-000000000000' }]),
      ),
    ).toBe('AGENT_VERSION_NOT_FOUND');
    expect(await codeOf(pricing.quote(prisma, []))).toBe('INVALID_AMOUNT');
    expect(
      await codeOf(pricing.quote(prisma, [{ agentVersionId: v.versionId, quantity: 0 }])),
    ).toBe('INVALID_AMOUNT');
  });
});
