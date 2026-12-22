import { z } from 'zod';
import type { Paginated } from './credits';
import { AGENT_LIMITS } from './registry';

/**
 * 服务报价、平台费与贡献奖励（11，PRD FR-14）。
 * P0 价格只有 free / fixed（每次成功验收的结果计价），价格随 Agent 版本冻结；
 * 平台费按费率版本在服务费小计上计算，向上取整。全部为整数积分。
 */

export const SERVICE_PRICE_MODES = ['FREE', 'FIXED'] as const;
export type ServicePriceMode = (typeof SERVICE_PRICE_MODES)[number];

/** 万分比基数：1000 bps = 10% */
export const BPS = 10_000;

/** 默认平台费规则（PRD FR-14 示例 10%）。数据库中的费率版本为准，此处只用于初始化。 */
export const DEFAULT_PLATFORM_FEE_RULE = { version: 1, rateBps: 1000, minCredits: 0 } as const;

/** 贡献奖励比例：成功验收服务费的 100%，向下取整（待运营评审）。 */
export const REWARD_RATIO_BPS = 10_000;

/** 一个报价项的最大数量 */
export const QUOTE_MAX_QUANTITY = 100;

export interface FeeRule {
  version: number;
  rateBps: number;
  minCredits: number;
}

/** 价格版本的校验：free 为 0；fixed 为 1 到上限的整数（上限与 07 注册表单一致）。 */
export function assertServicePrice(mode: ServicePriceMode, credits: number): void {
  if (!Number.isSafeInteger(credits)) throw new RangeError('价格必须是整数');
  if (mode === 'FREE' && credits !== 0) throw new RangeError('免费服务的价格必须为 0');
  if (mode === 'FIXED' && (credits < 1 || credits > AGENT_LIMITS.maxPriceCredits))
    throw new RangeError(`固定报价必须在 1 到 ${AGENT_LIMITS.maxPriceCredits} 积分之间`);
}

/** 平台费：服务费小计 × 费率，向上取整，且不低于最低收费；小计为 0（免费服务）时平台费为 0。 */
export function platformFeeOf(subtotal: number, rule: Pick<FeeRule, 'rateBps' | 'minCredits'>) {
  if (!Number.isSafeInteger(subtotal) || subtotal < 0)
    throw new RangeError('服务费小计必须是非负整数');
  if (subtotal === 0) return 0;
  // 整数运算向上取整，避免浮点误差
  const fee = Math.floor((subtotal * rule.rateBps + BPS - 1) / BPS);
  return Math.max(fee, rule.minCredits);
}

export interface QuoteLineInput {
  agentVersionId: string;
  unitCredits: number;
  quantity: number;
}

export interface QuoteLine extends QuoteLineInput {
  /** 服务费 = 单价 × 数量 */
  amount: number;
}

export interface QuoteCalculation {
  lines: QuoteLine[];
  subtotal: number;
  platformFee: number;
  total: number;
  feeRuleVersion: number;
}

/** 报价计算（纯函数，13 生成报价快照、前端预览共用）。 */
export function computeQuote(lines: QuoteLineInput[], rule: FeeRule): QuoteCalculation {
  const out = lines.map((l) => {
    if (!Number.isSafeInteger(l.quantity) || l.quantity < 1 || l.quantity > QUOTE_MAX_QUANTITY)
      throw new RangeError(`数量必须是 1 到 ${QUOTE_MAX_QUANTITY} 的整数`);
    if (!Number.isSafeInteger(l.unitCredits) || l.unitCredits < 0)
      throw new RangeError('单价必须是非负整数');
    return { ...l, amount: l.unitCredits * l.quantity };
  });
  const subtotal = out.reduce((s, l) => s + l.amount, 0);
  const platformFee = platformFeeOf(subtotal, rule);
  return {
    lines: out,
    subtotal,
    platformFee,
    total: subtotal + platformFee,
    feeRuleVersion: rule.version,
  };
}

/** 贡献奖励点数：服务费 × 奖励比例，向下取整。 */
export function rewardPointsOf(serviceCredits: number, ratioBps: number = REWARD_RATIO_BPS) {
  if (!Number.isSafeInteger(serviceCredits) || serviceCredits < 0)
    throw new RangeError('服务费必须是非负整数');
  return Math.floor((serviceCredits * ratioBps) / BPS);
}

// ───────────── 开发者贡献奖励 ─────────────

export const REWARD_LEDGER_TYPES = ['GRANT', 'REVERSAL'] as const;
export type RewardLedgerType = (typeof REWARD_LEDGER_TYPES)[number];

export const REWARD_LEDGER_TYPE_LABELS: Record<RewardLedgerType, string> = {
  GRANT: '验收发放',
  REVERSAL: '冲正',
};

/** 冲正的开发者可见原因（内部说明不对开发者展示，避免泄露用户身份或任务内容） */
export const REWARD_REVERSAL_REASONS = [
  'DISPUTE_OVERTURNED',
  'ACCEPTANCE_REVOKED',
  'ADMIN_CORRECTION',
] as const;
export type RewardReversalReason = (typeof REWARD_REVERSAL_REASONS)[number];

export const REWARD_REVERSAL_REASON_LABELS: Record<RewardReversalReason, string> = {
  DISPUTE_OVERTURNED: '争议改判',
  ACCEPTANCE_REVOKED: '验收撤销',
  ADMIN_CORRECTION: '平台更正',
};

export const REWARDS_PAGE_SIZE = 20;

/** 奖励流水（不含用户身份与任务内容，PRD §2）。 */
export interface DeveloperRewardEntry {
  id: string;
  type: RewardLedgerType;
  points: number;
  /** 来源：服务与版本、任务与报价项 */
  agentId: string | null;
  agentName: string | null;
  version: number | null;
  jobId: string | null;
  quoteItemId: string | null;
  serviceCredits: number | null;
  /** 冲正原因码（发放为空） */
  reasonCode: RewardReversalReason | null;
  createdAt: string;
}

export interface DeveloperRewardsView extends Paginated<DeveloperRewardEntry> {
  balance: number;
  totalGranted: number;
  /** 17：按日期筛选时，范围内的发放合计（不含冲正）；未筛选为 null */
  grantedInRange: number | null;
}

const isoDateTime = z.iso.datetime({ offset: true, message: '必须是 ISO 8601 时间' });

export const developerRewardsQuerySchema = z
  .object({
    from: isoDateTime.optional(),
    to: isoDateTime.optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(REWARDS_PAGE_SIZE),
  })
  .refine((q) => !q.from || !q.to || new Date(q.from) <= new Date(q.to), {
    path: ['to'],
    message: '结束时间不能早于开始时间',
  });
export type DeveloperRewardsQuery = z.infer<typeof developerRewardsQuerySchema>;
