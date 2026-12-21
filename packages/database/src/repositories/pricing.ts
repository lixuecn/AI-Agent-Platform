import {
  assertServicePrice,
  computeQuote,
  DEFAULT_PLATFORM_FEE_RULE,
  type FeeRule,
  type QuoteCalculation,
  type QuoteLine,
  type ServicePriceMode,
} from '@agent-studio/contracts';
import type { AgentPricing } from '../generated/prisma/client';
import { CreditsError } from '../errors';
import type { Db } from './db';

/**
 * 服务价格版本与平台费规则（11 DES-001）。
 * 价格版本随 Agent 版本冻结：07 审核通过时在创建版本的事务内调用 createPriceVersion；
 * 数据库触发器校验版本与价格版本一致，且价格版本不可修改、不可删除。
 */

function invalid(e: unknown): never {
  if (e instanceof RangeError) throw new CreditsError('INVALID_AMOUNT', e.message);
  throw e;
}

/** 为 Agent 的某个版本号创建价格版本（REQ-001）。free 为 0，fixed 为 1 到上限的整数。 */
export async function createPriceVersion(
  db: Db,
  p: { agentId: string; version: number; mode: ServicePriceMode; credits: number },
): Promise<AgentPricing> {
  try {
    assertServicePrice(p.mode, p.credits);
  } catch (e) {
    invalid(e);
  }
  return db.agentPricing.create({
    data: { agentId: p.agentId, version: p.version, mode: p.mode, credits: p.credits },
  });
}

/** 07 草稿中的报价方式（free / fixed）→ 价格版本模式。 */
export function priceModeOf(draftMode: string): ServicePriceMode {
  if (draftMode === 'fixed') return 'FIXED';
  if (draftMode === 'free') return 'FREE';
  throw new CreditsError('INVALID_AMOUNT', `未知的报价方式：${draftMode}`);
}

/** 写入默认平台费规则（版本 1，10%）；已存在则不变。供种子数据与测试使用（迁移也会写入）。 */
export async function ensureDefaultFeeRule(db: Db): Promise<void> {
  const { version, rateBps, minCredits } = DEFAULT_PLATFORM_FEE_RULE;
  await db.platformFeeRule.createMany({
    data: [{ version, rateBps, minCredits }],
    skipDuplicates: true,
  });
}

/** 新增平台费规则版本（只能追加）。版本号自动递增；生效时间缺省为现在。 */
export async function createFeeRule(
  db: Db,
  p: { rateBps: number; minCredits?: number; effectiveFrom?: Date },
): Promise<FeeRule> {
  const minCredits = p.minCredits ?? 0;
  if (!Number.isInteger(p.rateBps) || p.rateBps < 0 || p.rateBps > 10_000)
    throw new CreditsError('INVALID_AMOUNT', '费率必须是 0–10000 的整数（万分比）');
  if (!Number.isInteger(minCredits) || minCredits < 0)
    throw new CreditsError('INVALID_AMOUNT', '最低平台费必须是非负整数');
  const last = await db.platformFeeRule.findFirst({ orderBy: { version: 'desc' } });
  const row = await db.platformFeeRule.create({
    data: {
      version: (last?.version ?? 0) + 1,
      rateBps: p.rateBps,
      minCredits,
      ...(p.effectiveFrom ? { effectiveFrom: p.effectiveFrom } : {}),
    },
  });
  return { version: row.version, rateBps: row.rateBps, minCredits: row.minCredits };
}

/** 当前生效的平台费规则：生效时间不晚于 `at` 的最新版本。 */
export async function currentFeeRule(db: Db, at: Date = new Date()): Promise<FeeRule> {
  const row = await db.platformFeeRule.findFirst({
    where: { effectiveFrom: { lte: at } },
    orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }],
  });
  if (!row) throw new CreditsError('PRICE_NOT_CONFIGURED', '平台费规则未配置');
  return { version: row.version, rateBps: row.rateBps, minCredits: row.minCredits };
}

export interface QuoteItemInput {
  agentVersionId: string;
  quantity?: number;
}

export interface ResolvedQuoteLine extends QuoteLine {
  agentId: string;
  priceVersionId: string;
  mode: ServicePriceMode;
}

export interface Quote extends Omit<QuoteCalculation, 'lines'> {
  lines: ResolvedQuoteLine[];
}

/**
 * 报价（REQ-002，供 13 生成报价快照）：按各 Agent 版本冻结的价格版本计算服务费，
 * 平台费 = ceil(小计 × 费率)，小计为 0 时为 0。不检查版本是否可执行（由调用方判定）。
 */
export async function quote(db: Db, items: QuoteItemInput[], rule?: FeeRule): Promise<Quote> {
  if (items.length === 0) throw new CreditsError('INVALID_AMOUNT', '报价至少包含一个服务');
  const ids = [...new Set(items.map((i) => i.agentVersionId))];
  const versions = await db.agentVersion.findMany({
    where: { id: { in: ids } },
    select: { id: true, agentId: true, pricing: true },
  });
  const missing = ids.filter((id) => !versions.some((v) => v.id === id));
  if (missing.length > 0)
    throw new CreditsError('AGENT_VERSION_NOT_FOUND', `服务版本不存在：${missing.join('、')}`);
  // 价格版本由数据库保证存在（CHECK + 触发器），这里只做防御
  const byId = new Map(
    versions.map((v) => {
      if (!v.pricing)
        throw new CreditsError('PRICE_NOT_CONFIGURED', `服务版本缺少价格版本：${v.id}`);
      return [v.id, { ...v, pricing: v.pricing }] as const;
    }),
  );
  const feeRule = rule ?? (await currentFeeRule(db));
  let calc: QuoteCalculation;
  try {
    calc = computeQuote(
      items.map((i) => ({
        agentVersionId: i.agentVersionId,
        unitCredits: byId.get(i.agentVersionId)!.pricing.credits,
        quantity: i.quantity ?? 1,
      })),
      feeRule,
    );
  } catch (e) {
    invalid(e);
  }
  return {
    ...calc,
    lines: calc.lines.map((l) => {
      const v = byId.get(l.agentVersionId)!;
      return { ...l, agentId: v.agentId, priceVersionId: v.pricing.id, mode: v.pricing.mode };
    }),
  };
}
